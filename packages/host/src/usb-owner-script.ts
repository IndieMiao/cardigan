/**
 * C-974: Python functions shared by host-owned scripts that ask which
 * processes hold USB devices (no device or adb server is touched). Needs
 * `os,plistlib,pwd,subprocess,sys` imported by the including script.
 *
 * `usb_owners(serials)`: `{pid: [name, [serials]]}` of the processes holding
 * these USB devices exclusively; None when the registry cannot be read.
 * macOS: `UsbExclusiveOwner` ("pid 1234, adb") on the device or one of its
 * interfaces in `ioreg`; Linux: processes with the device's
 * `/dev/bus/usb/BBB/DDD` open (another account's only when readable).
 *
 * `proc_info(pid)`: uid, account, ppid, start stamp, age in seconds and argv
 * of any process (argv may be empty when not readable); None when gone.
 *
 * `server_port(pid, info)`: the adb server port of an adb process: from its
 * argv (`-L tcp:<port>` as an adb client starts it, or `-P <port>`), then from
 * its listening sockets (`lsof` / procfs for this account, `netstat` on
 * macOS); None when unknown.
 *
 * `process_session(pid)`: `<Assignment>.<Run>` from its environment (Linux,
 * this account) or the Assignment its working directory belongs to.
 */
export const USB_OWNER_PY = `def _kids(d):
 c=d.get('IORegistryEntryChildren')
 return [k for k in c if isinstance(k,dict)] if isinstance(c,list) else []
def _usb_device(d): return 'idProduct' in d and 'bInterfaceClass' not in d and 'bInterfaceNumber' not in d
def _owner_pid(v):
 if not isinstance(v,str): return None
 t=v.split('pid ',1)
 n=t[1].split(',')[0].strip() if len(t)>1 else ''
 return int(n) if n.isdigit() and int(n)>0 else None
def usb_owners(want):
 found={}
 def note(pid,name,serial):
  e=found.setdefault(pid,[name,[]])
  if serial not in e[1]: e[1].append(serial)
 if sys.platform=='darwin':
  try:
   out=subprocess.run(['/usr/sbin/ioreg','-a','-r','-c','IOUSBHostDevice','-l'],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=5,check=True).stdout
   roots=plistlib.loads(out) if out.strip() else []
  except Exception:
   return None
  if not isinstance(roots,list): return None
  def owners(d,top):
   r={}
   v=d.get('UsbExclusiveOwner')
   p=_owner_pid(v)
   if p: r[p]=v.split(',',1)[1].strip() if ',' in v else ''
   for k in _kids(d):
    if not _usb_device(k): r.update(owners(k,False))
   return r
  def walk(d):
   if _usb_device(d):
    s=d.get('USB Serial Number') or d.get('kUSBSerialNumberString')
    if isinstance(s,str) and s.strip() in want:
     for p,name in owners(d,True).items(): note(p,name,s.strip())
   for k in _kids(d): walk(k)
  for r in roots:
   if isinstance(r,dict): walk(r)
  return found
 base='/sys/bus/usb/devices'
 nodes={}
 try:
  names=os.listdir(base)
 except OSError:
  return None
 for n in names:
  if ':' in n: continue
  try:
   with open(os.path.join(base,n,'serial')) as f: s=f.read().strip()
   if s not in want: continue
   with open(os.path.join(base,n,'busnum')) as f: b=int(f.read().strip())
   with open(os.path.join(base,n,'devnum')) as f: v=int(f.read().strip())
  except (OSError,ValueError):
   continue
  nodes['/dev/bus/usb/%03d/%03d'%(b,v)]=s
 if not nodes: return found
 for d in os.listdir('/proc'):
  if not d.isdigit(): continue
  try:
   for fd in os.listdir('/proc/%s/fd'%d):
    l=os.readlink('/proc/%s/fd/%s'%(d,fd))
    if l in nodes:
     try:
      with open('/proc/%s/comm'%d) as f: name=f.read().strip()
     except OSError:
      name=''
     note(int(d),name,nodes[l])
  except OSError:
   continue
 return found
def _etime(v):
 d,_,v=v.rpartition('-')
 try:
  s=0
  for p in v.split(':'): s=s*60+int(p)
  return s+int(d or 0)*86400
 except ValueError:
  return 0
def proc_info(pid):
 if sys.platform.startswith('linux'):
  try:
   uid=os.stat('/proc/%d'%pid).st_uid
   with open('/proc/%d/stat'%pid,'rb') as f: x=f.read(4096).rsplit(b')',1)[1].split()
   if x[0]==b'Z': return None
   try:
    with open('/proc/%d/cmdline'%pid,'rb') as f: argv=[a.decode('utf-8','replace') for a in f.read(65536).split(bytes(1)) if a]
   except OSError:
    argv=[]
   with open('/proc/uptime') as f: up=float(f.read().split()[0])
   info=dict(uid=uid,ppid=int(x[1]),start=x[19].decode(),age=up-int(x[19])/os.sysconf('SC_CLK_TCK'),argv=argv)
  except (OSError,IndexError,ValueError):
   return None
 else:
  try:
   o=subprocess.run(['/bin/ps','-ww','-p',str(pid),'-o','uid=,ppid=,etime=,lstart=,command='],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=3,text=True).stdout.split()
   if len(o)<8: return None
   info=dict(uid=int(o[0]),ppid=int(o[1]),start=' '.join(o[3:8]),age=_etime(o[2]),argv=o[8:])
  except (OSError,subprocess.SubprocessError,ValueError):
   return None
 try:
  info['user']=pwd.getpwuid(info['uid']).pw_name
 except KeyError:
  info['user']=str(info['uid'])
 return info
def _port(v):
 v=v.rsplit(':',1)[-1]
 return int(v) if v.isdigit() and 0<int(v)<65536 else None
def server_port(pid,info):
 a=info.get('argv') or []
 for i in range(1,len(a)-1):
  if a[i]=='-L' and a[i+1].startswith('tcp:'): return _port(a[i+1])
  if a[i]=='-P': return _port(a[i+1])
 if sys.platform.startswith('linux'):
  inode={}
  for f in ('/proc/net/tcp','/proc/net/tcp6'):
   try:
    with open(f) as h: rows=h.read().splitlines()[1:]
   except OSError:
    continue
   for r in rows:
    x=r.split()
    if len(x)>9 and x[3]=='0A':
     try: inode['socket:[%s]'%x[9]]=int(x[1].rsplit(':',1)[1],16)
     except ValueError: pass
  try:
   for fd in os.listdir('/proc/%d/fd'%pid):
    l=os.readlink('/proc/%d/fd/%s'%(pid,fd))
    if l in inode: return inode[l]
  except OSError:
   pass
  return None
 try:
  o=subprocess.run(['/usr/sbin/lsof','-nP','-a','-p',str(pid),'-iTCP','-sTCP:LISTEN','-Fn'],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=3,text=True).stdout
  for l in o.splitlines():
   if l[:1]=='n' and _port(l[1:]): return _port(l[1:])
 except (OSError,subprocess.SubprocessError):
  pass
 try:
  o=subprocess.run(['/usr/sbin/netstat','-anv','-p','tcp'],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=3,text=True).stdout
  for l in o.splitlines():
   x=l.split()
   if 'LISTEN' not in x or len(x)<4: continue
   tail=x[x.index('LISTEN')+1:]
   if any(t==str(pid) or t.endswith(':%d'%pid) for t in tail):
    v=x[3].rsplit('.',1)[-1]
    if v.isdigit() and 0<int(v)<65536: return int(v)
 except (OSError,subprocess.SubprocessError):
  pass
 return None
_ASG=re.compile('/(?:runs|worktrees|builds)/[^/]+/(A-[0-9]{1,12})(?:/|$)')
_RUN=re.compile('A-[0-9]{1,12}[.]R-[0-9]{1,12}')
def process_session(pid):
 try:
  with open('/proc/%d/environ'%pid,'rb') as f:
   for e in f.read(262144).split(bytes(1)):
    if e.startswith(b'CARDIGAN_RESOURCE_SESSION='):
     v=e[26:].decode('ascii','replace')
     if _RUN.fullmatch(v): return v
 except OSError:
  pass
 cwd=None
 if sys.platform.startswith('linux'):
  try:
   cwd=os.readlink('/proc/%d/cwd'%pid)
  except OSError:
   pass
 else:
  try:
   o=subprocess.run(['/usr/sbin/lsof','-a','-p',str(pid),'-d','cwd','-Fn'],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=3,text=True).stdout
   cwd=next((l[1:] for l in o.splitlines() if l[:1]=='n'),None)
  except (OSError,subprocess.SubprocessError):
   pass
 m=_ASG.search(cwd or '')
 return m.group(1) if m else None
def is_adb(name,info):
 a=info.get('argv') or []
 return name=='adb' or (bool(a) and os.path.basename(a[0])=='adb')
`;
