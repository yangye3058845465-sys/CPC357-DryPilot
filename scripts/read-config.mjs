export async function readConfig(){
 process.stdout.write('Ready for private configuration on stdin (input is hidden).\n');
 const raw=!!process.stdin.isTTY&&typeof process.stdin.setRawMode==='function';if(raw)process.stdin.setRawMode(true);
 return await new Promise((resolve,reject)=>{let text='';const handler=chunk=>{text+=chunk.toString();const end=text.search(/[\r\n]/);if(end<0)return;process.stdin.off('data',handler);if(raw)process.stdin.setRawMode(false);process.stdin.pause();try{resolve(JSON.parse(text.slice(0,end)));}catch{reject(Error('Invalid private configuration.'));}};process.stdin.on('data',handler);process.stdin.resume();});
}
