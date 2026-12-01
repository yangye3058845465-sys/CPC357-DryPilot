import fs from 'node:fs';
import path from 'node:path';
const root=process.cwd(),out=path.join(root,'dist');
const assets={};for(const [url,file,type]of [['/','index.html','text/html; charset=utf-8'],['/app.css','app.css','text/css; charset=utf-8'],['/app.js','app.js','application/javascript; charset=utf-8']])assets[url]={body:fs.readFileSync(path.join(root,'src',file),'utf8'),type};
fs.mkdirSync(path.join(out,'server'),{recursive:true});fs.mkdirSync(path.join(out,'.openai'),{recursive:true});
fs.writeFileSync(path.join(out,'server','index.js'),'const ASSETS='+JSON.stringify(assets)+';\n'+fs.readFileSync(path.join(root,'src','worker.js'),'utf8'));
fs.copyFileSync(path.join(root,'.openai','hosting.json'),path.join(out,'.openai','hosting.json'));
fs.cpSync(path.join(root,'drizzle'),path.join(out,'drizzle'),{recursive:true});
console.log('Built cloud Worker, dashboard assets, and schema migrations.');
