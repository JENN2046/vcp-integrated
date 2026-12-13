// Minimal Native Messaging transport. No browser or device credentials here.
#import <Foundation/Foundation.h>
#import <CommonCrypto/CommonHMAC.h>
#import <mach-o/dyld.h>
#import <sys/socket.h>
#import <sys/stat.h>
#import <sys/un.h>
#import <poll.h>
#import <fcntl.h>
#import <unistd.h>
#import <signal.h>

static bool transfer(int fd, void *buf, size_t n, bool writing) {
    while (n) {
        ssize_t got = writing ? write(fd,buf,n) : read(fd,buf,n);
        if (got < 0 && errno == EINTR) continue;
        if (got <= 0) return false;
        n -= got;
        buf = (char *)buf + got;
    }
    return true;
}
static bool frame(int from, int to) {
    uint32_t n;
    unsigned char buf[65536];
    return transfer(from,&n,sizeof n,false) && n && n<=sizeof buf &&
        transfer(from,buf,n,false) && transfer(to,&n,sizeof n,true) && transfer(to,buf,n,true);
}
static NSData *privateFile(const char *name, int limit) {
    int fd = open(name,O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    if (fd < 0) return nil;
    struct stat s;
    NSMutableData *b = nil;
    if (!fstat(fd,&s) && S_ISREG(s.st_mode) && s.st_uid==getuid() &&
        s.st_nlink==1 && !(s.st_mode & 0077) && s.st_size>0 && s.st_size<=limit) {
        b = [NSMutableData dataWithLength:s.st_size];
        if (!transfer(fd,b.mutableBytes,b.length,false)) b=nil;
    }
    close(fd);
    return b;
}
static NSDictionary *object(NSData *b) {
    id value = b ? [NSJSONSerialization JSONObjectWithData:b options:0 error:NULL] : nil;
    return [value isKindOfClass:NSDictionary.class] ? value : nil;
}
int main(int argc, char **argv) {
    @autoreleasepool {
        signal(SIGPIPE,SIG_IGN);
        alarm(5);
        char file[PATH_MAX], canonical[PATH_MAX];
        uint32_t capacity=sizeof file;
        if (argc<2 || _NSGetExecutablePath(file,&capacity) || !realpath(file,canonical)) return 2;
        NSString *root = [[NSString stringWithUTF8String:canonical] stringByDeletingLastPathComponent];
        struct stat s;
        if (chdir(root.fileSystemRepresentation) || stat(".",&s) || s.st_uid!=getuid() || (s.st_mode&0077)) return 2;
        NSString *origin=object(privateFile("host.json",8192))[@"origin"];
        if (![origin isKindOfClass:NSString.class] || ![origin isEqualToString:[NSString stringWithUTF8String:argv[1]]]) return 2;
        if (lstat("share.sock",&s) || !S_ISSOCK(s.st_mode) || s.st_uid!=getuid() || (s.st_mode&0077)) return 3;
        struct sockaddr_un address={0};
        address.sun_family=AF_UNIX;
        strlcpy(address.sun_path,"share.sock",sizeof address.sun_path);
        int fd=socket(AF_UNIX,SOCK_STREAM,0);
        if (fd<0 || connect(fd,(struct sockaddr *)&address,sizeof address)) return 3;
        uint32_t n;
        if (!transfer(fd,&n,4,false) || !n || n>1024) return 4;
        NSMutableData *packet=[NSMutableData dataWithLength:n];
        if (!transfer(fd,packet.mutableBytes,n,false)) return 4;
        NSDictionary *hello=object(packet);
        NSString *challenge=hello[@"challenge"];
        if (![hello[@"type"] isEqual:@"challenge"] || ![challenge isKindOfClass:NSString.class] || challenge.length!=64) return 4;
        NSData *key=privateFile("channel.key",32);
        if (key.length!=32) return 4;
        NSData *data=[challenge dataUsingEncoding:NSUTF8StringEncoding];
        unsigned char bytes[32];
        CCHmac(kCCHmacAlgSHA256,key.bytes,key.length,data.bytes,data.length,bytes);
        NSMutableString *proof=[NSMutableString string];
        for (int i=0;i<32;i++) [proof appendFormat:@"%02x",bytes[i]];
        NSData *reply=[NSJSONSerialization dataWithJSONObject:@{@"type":@"bind",@"proof":proof} options:0 error:NULL];
        n=(uint32_t)reply.length;
        if (!n || !transfer(fd,&n,4,true) || !transfer(fd,(void *)reply.bytes,n,true)) return 4;
        alarm(0);
        struct pollfd streams[2]={{STDIN_FILENO,POLLIN,0},{fd,POLLIN,0}};
        for (;;) {
            int count=poll(streams,2,-1);
            if (count<0 && errno==EINTR) continue;
            if (count<=0) break;
            for(int i=0;i<2;i++){
                if (!streams[i].revents) continue;
                if (!(streams[i].revents & POLLIN)) return 0;
                alarm(5);
                if (!frame(streams[i].fd,i?STDOUT_FILENO:fd)) return 0;
                alarm(0);
            }
        }
    }
    return 0;
}
