// User-scoped Native Messaging relay. No VCP profile, token, network or page storage.
using System;
using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Threading;
using System.Security.Cryptography;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Web.Script.Serialization;
using System.Collections.Generic;
using Microsoft.Win32;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;

class BrowserHost {
    const string Prefix = @"Software\Google\Chrome\NativeMessagingHosts\";
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 65536, RecursionLimit = 8 };
    static readonly SecurityIdentifier User = WindowsIdentity.GetCurrent().User;

    static void Check(bool ok) { if (!ok) throw new InvalidDataException(); }
    static string Hex(byte[] data) { return BitConverter.ToString(data).Replace("-", "").ToLowerInvariant(); }
    static string Mac(byte[] key, string data) {
        using (var h = new HMACSHA256(key)) return Hex(h.ComputeHash(Encoding.ASCII.GetBytes(data)));
    }
    static void Private(string path, bool create) {
        Check(Path.IsPathRooted(path));
        if (create) {
            Check(!Directory.Exists(path) && Directory.Exists(Path.GetDirectoryName(path)));
            var security = new DirectorySecurity();
            security.SetOwner(User);
            security.SetAccessRuleProtection(true,false);
            security.AddAccessRule(new FileSystemAccessRule(User,FileSystemRights.FullControl,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
            Directory.CreateDirectory(path,security);
        }
        Check((File.GetAttributes(path) & FileAttributes.ReparsePoint)==0);
        var acl=Directory.GetAccessControl(path);
        Check(User.Equals(acl.GetOwner(typeof(SecurityIdentifier))));
        Check(acl.AreAccessRulesProtected);
        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier)))
            Check(rule.AccessControlType != AccessControlType.Allow || User.Equals(rule.IdentityReference));
    }
    // RegistryKey.CreateSubKey alone cannot distinguish a concurrent installation.
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode)]
    static extern int RegCreateKeyEx(IntPtr parent, string name, int reserved, string cls, int opts,
        int access, IntPtr security, out Microsoft.Win32.SafeHandles.SafeRegistryHandle key, out int disposition);
    static void Registration(string action, string name, string path) {
        Check(Regex.IsMatch(name, @"\Acom\.vcp\.desktop\.read(?:\.lab[a-f0-9]{24})?\z") && Path.IsPathRooted(path));
        string sub = Prefix+name;
        using(var hive=RegistryKey.OpenBaseKey(RegistryHive.CurrentUser, RegistryView.Registry32)) {
            using (var k=hive.OpenSubKey(sub)) {
                if(k!=null) {
                    Check(k.ValueCount==1 && k.SubKeyCount==0 && k.GetValueKind("")==RegistryValueKind.String &&
                        (string)k.GetValue("")==path && action!="register");
                    if(action=="unregister")hive.DeleteSubKey(sub);
                    Console.Write("owned"); return;
                }
            }
            if(action!="register") {Console.Write("absent"); return;}
            int disp;
            Microsoft.Win32.SafeHandles.SafeRegistryHandle handle;
            Check(RegCreateKeyEx(new IntPtr(unchecked((int)0x80000001)),sub,0,null,0,0x202,IntPtr.Zero,out handle,out disp)==0);
            using(handle) {
                Check(disp==1);
                using(var k=RegistryKey.FromHandle(handle,RegistryView.Registry32)) k.SetValue("",path,RegistryValueKind.String);
            }
            Console.Write("created");
        }
    }
    static byte[] Read(Stream stream, int max) {
        var r=new BinaryReader(stream);
        int size=r.ReadInt32();
        Check(size>0 && size<=max);
        byte[] data=r.ReadBytes(size);
        Check(data.Length==size);
        return data;
    }
    static void Write(Stream stream, byte[] frame) {
        byte[] header=BitConverter.GetBytes(frame.Length);
        stream.Write(header,0,4);stream.Write(frame,0,frame.Length);stream.Flush();
    }
    static void Relay(Stream from,Stream to) {
        try {while(true)Write(to,Read(from,65536));} catch { Environment.Exit(0); }
    }
    static int Main(string[] args) {
        try {
            if(args.Length==2 && (args[0]=="secure" || args[0]=="inspect")) {
                Private(args[1],args[0]=="secure");return 0;
            }
            if(args.Length==3 && (args[0]=="register" || args[0]=="status" || args[0]=="unregister")) {
                Registration(args[0],args[1],args[2]);return 0;
            }
            string root=Path.GetDirectoryName(typeof(BrowserHost).Assembly.Location);
            Private(root,false);
            var config=Json.Deserialize<Dictionary<string,object>>(File.ReadAllText(Path.Combine(root,"host.json")));
            Check(args.Length>=1 && (string)config["origin"]==args[0] &&
                  Regex.IsMatch(args[0],@"\Achrome-extension://[a-p]{32}/\z"));
            byte[] key=File.ReadAllBytes(Path.Combine(root,"channel.key"));
            Check(key.Length==32);
            string name="vcp-share-"+Mac(key,"pipe");
            using (var pipe=new NamedPipeClientStream(".",name,PipeDirection.InOut,PipeOptions.Asynchronous,TokenImpersonationLevel.Identification)) {
                pipe.Connect(3000);
                using(var timeout=new Timer(_=>Environment.Exit(3),null,5000,Timeout.Infinite)) {
                    var msg=Json.Deserialize<Dictionary<string,string>>(Encoding.UTF8.GetString(Read(pipe,1024)));
                    string nonce=msg["challenge"];
                    Check(msg["type"]=="challenge" && Regex.IsMatch(nonce,@"\A[a-f0-9]{64}\z") && msg["server"]==Mac(key,"server:"+nonce));
                    Write(pipe,Encoding.UTF8.GetBytes(Json.Serialize(new {type="bind",proof=Mac(key,nonce)})));
                }
                new Thread(()=>Relay(Console.OpenStandardInput(),pipe)){ IsBackground=true }.Start();
                Relay(pipe,Console.OpenStandardOutput());
            }
            return 0;
        } catch {return 2;}
    }
}
