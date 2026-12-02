import { access, mkdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { chromium, firefox } from '@playwright/test';
const root=fileURLToPath(new URL('../../',import.meta.url)), output=path.join(root,'docs/assets');
const base='http://127.0.0.1:4187/CLASSifiedisRUPTed/';
const server=spawn(process.execPath,['tools/pages/serve.mjs'],{cwd:root,stdio:'ignore'});
let browser;
async function ready(){for(let i=0;i<100;i++){if(server.exitCode!==null)throw Error(`Pages preview exited with ${server.exitCode}.`);try{if((await fetch(base)).ok)return}catch{}await delay(100)}throw Error('Pages preview did not start within 10 seconds.')}
try{
 await mkdir(output,{recursive:true});await ready();
 let executablePath=process.env.PLAYWRIGHT_EXECUTABLE_PATH;
 if(!executablePath&&process.platform==='linux'){try{await access('/usr/bin/chromium');executablePath='/usr/bin/chromium'}catch{}}
 const type=process.env.PLAYWRIGHT_BROWSER==='firefox'?firefox:chromium;
 browser=await type.launch({headless:true,executablePath:type===chromium?executablePath:undefined,args:executablePath&&type===chromium?['--no-sandbox']:[]});
 const targets=[
  {name:'classrupted-demo-desktop',path:'./',viewport:{width:1440,height:1000},app:false},
  {name:'classrupted-demo-mobile',path:'./',viewport:{width:390,height:844},app:false},
  {name:'classrupted-app-desktop',path:'./app/',viewport:{width:1440,height:1000},app:true},
  {name:'classrupted-app-mobile',path:'./app/',viewport:{width:390,height:844},app:true}
 ].filter(x=>!process.env.SCREENSHOT_TARGET||x.name===process.env.SCREENSHOT_TARGET);
 if(!targets.length)throw Error(`Unknown SCREENSHOT_TARGET: ${process.env.SCREENSHOT_TARGET}`);
 for(const t of targets){const ctx=await browser.newContext({viewport:t.viewport,deviceScaleFactor:1});const page=await ctx.newPage();await page.goto(new URL(t.path,base).href,{waitUntil:'networkidle'});if(t.app){await page.locator('#pages-demo-notice').waitFor({state:'visible'});await page.locator('#access').waitFor({state:'visible'})}const file=path.join(output,`${t.name}.png`);await page.screenshot({path:file,fullPage:true});console.log(`Captured ${path.relative(root,file)}`);await ctx.close()}
}finally{await browser?.close();server.kill('SIGTERM')}
