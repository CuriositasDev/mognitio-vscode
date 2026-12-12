const fs=require('node:fs'),path=require('node:path');
// Public distributions may use either the original Python LSP or selfhost entry.
exports.ownedServers=()=>fs.readFileSync(`/proc/${process.pid}/task/${process.pid}/children`,'utf8')
 .trim().split(' ').filter(Boolean).filter(pid=>{
  try{
   const args=fs.readFileSync(`/proc/${pid}/cmdline`,'utf8').split('\0').filter(Boolean);
   return args.includes('--stdio') && (args.some(arg=>arg.endsWith('/lsp/server.py')) ||
    args.some(arg=>path.basename(arg)==='mognitio-lsp'));
  }catch{return false;}
 }).sort();
