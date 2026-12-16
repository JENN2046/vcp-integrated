"""Exercise the foreground SSH reverse tunnel against an unprivileged, disposable sshd."""
from contextlib import ExitStack
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import json, os, pwd, socket, subprocess, tempfile, threading, time, urllib.request


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def wait_for(check):
    for _ in range(120):
        if check():
            return
        time.sleep(.04)
    raise TimeoutError('loopback health check')


def stop(child):
    if child.poll() is None:
        child.terminate()
    child.wait(5)


# Public repository license served under its actual content hash (LFS OID).
data = (Path(__file__).resolve().parents[2] / 'LICENSE').read_bytes()
oid = sha256(data).hexdigest()


class ObjectHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != '/objects/' + oid:
            return self.send_error(404)
        self.send_response(200)
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


def main():
    assert os.getuid() != 0
    with tempfile.TemporaryDirectory(prefix='ssh-r1-', dir=Path.cwd().parent) as tmp, ExitStack() as stack:
        root = Path(tmp)
        for k in ('host', 'client'):
            subprocess.run(['ssh-keygen', '-q', '-N', '', '-t', 'ed25519', '-f', str(root/k)], check=True)
        web = stack.enter_context(ThreadingHTTPServer(('127.0.0.1', 0), ObjectHandler))
        threading.Thread(target=web.serve_forever, daemon=True).start()
        stack.callback(web.shutdown)
        port, remote = free_port(), free_port()
        user = pwd.getpwuid(os.getuid()).pw_name
        (root/'known').write_text(f'[127.0.0.1]:{port} ' + (root/'host.pub').read_text())
        (root/'sshd').write_text(f"""ListenAddress 127.0.0.1
Port {port}
PidFile {root}/pid
HostKey {root}/host
AuthorizedKeysFile {root}/client.pub
AuthenticationMethods publickey
AllowUsers {user}
PasswordAuthentication no
KbdInteractiveAuthentication no
AllowTcpForwarding remote
PermitListen 127.0.0.1:{remote}
MaxSessions 1
ForceCommand /usr/bin/true
""")
        def launch(args):
            p = subprocess.Popen(args, stdin=subprocess.DEVNULL)
            stack.callback(stop,p)
            return p
        daemon = launch(['/usr/sbin/sshd', '-D', '-e', '-f', str(root/'sshd')])
        wait_for(lambda: (root/'pid').exists() or daemon.poll() is not None)
        assert daemon.poll() is None
        common = ['ssh','-F','/home/jenn/.ssh/config','-NT','-p',str(port),'-i',str(root/'client'),
                  '-o','IdentitiesOnly=yes','-o','IdentityAgent=none','-o','BatchMode=yes',
                  '-o','StrictHostKeyChecking=yes','-o','UserKnownHostsFile='+str(root/'known'),
                  '-o','GlobalKnownHostsFile=/dev/null','-o','ExitOnForwardFailure=yes',
                  '-o','ServerAliveInterval=2','-o','ServerAliveCountMax=2']
        host = [user+'@127.0.0.1']
        forwarding = ['-R', f'127.0.0.1:{remote}:127.0.0.1:{web.server_port}']
        def read():
            try:
                with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(
                        f'http://127.0.0.1:{remote}/objects/{oid}',timeout=1) as r:
                    return sha256(r.read()).hexdigest()==oid
            except OSError:
                return False
        control = ['-o','ControlMaster=auto','-o','ControlPersist=10','-S',str(root/'mux')]
        master = launch(common+['-o','ControlPersist=no','-M','-S',str(root/'mux')]+host)
        wait_for(lambda: (root/'mux').exists())
        child = launch(common+control+forwarding+host)
        wait_for(read)
        exit_code = child.wait(3)
        assert exit_code == 0 and master.poll() is None and read()
        stop(master)
        wait_for(lambda: not read())
        isolated = common+['-S','none','-o','ControlMaster=no','-o','ControlPersist=no']+forwarding+host
        worker = launch(isolated)
        wait_for(read)
        assert worker.poll() is None
        stop(worker)
        wait_for(lambda: not read())
        recovered = launch(isolated)
        wait_for(read)
        assert recovered.poll() is None
        print(json.dumps(dict(oid=oid,size=len(data),mux_exit=exit_code,master_retained_forward=True,
                              foreground=True,disconnect_observed=True,restarts=1,recovered=True)))


if __name__ == '__main__':
    main()
