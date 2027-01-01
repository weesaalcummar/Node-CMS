import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createCmsApp } from '../src/core/app-factory.js';

test('Installer survives restart, cookie loss and expired tokens without replaying successful writes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-token-'));
  const previous = process.env.BH_ALLOW_SQLITE_TEST;
  const open = () => createCmsApp({appRoot:process.cwd(), sharedRoot:root, consoleLogging:false});
  process.env.BH_ALLOW_SQLITE_TEST = 'true';
  let {app} = await open();
  try {
    const headers = {host:'127.0.0.1:3000','x-forwarded-proto':'https',
      'x-forwarded-host':'cms.example.test',origin:'https://cms.example.test'};
    const page = await app.inject({url:'/install',headers});
    assert.match(page.body,/brand\/web-logo-330\.png/);
    assert.ok(!String(page.headers['content-security-policy']).includes('https://images.baskethunt.com/web-logo.png'));
  assert.ok(String(page.headers['content-security-policy']).includes("img-src 'self' data:"));
    const token = page.body.match(/name="csrf-token" content="([^"]+)"/)?.[1];
    assert.ok(token);
    await app.close();
    app = (await open()).app;
    const db = await app.inject({method:'POST',url:'/install/test-db',headers,payload:{_csrf:token,driver:'sqlite'}});
    assert.equal(db.statusCode,200);
    const blocked = await app.inject({method:'POST',url:'/install/execute',
      headers:{...headers,origin:'https://other.example.test'}, payload:{_csrf:token}});
    assert.equal(blocked.statusCode,403);
    assert.equal(blocked.json().code,'INSTALL_ORIGIN');
    const meta = {content:'expired'};
    const statuses:number[] = [];
    type Wizard = {submitInstall:()=>Promise<void>, step:number, installError:string};
    let createWizard!: (fails:boolean,sqlite:boolean)=>Wizard;
    // Run the shipped client with a minimal Alpine adapter and actual Fastify routes.
    vm.runInNewContext(fs.readFileSync('public/assets/js/cms.js','utf8'),{
      document:{
        documentElement:{classList:{contains:()=>true,remove:()=>{}}},
        querySelector:()=>meta,
        addEventListener:(event:string,fn:()=>void)=>{if(event==='alpine:init') fn();}
      },
      window:{addEventListener:()=>{},Alpine:{data:(name:string,fn:typeof createWizard)=>{
        if(name==='installerWizard') createWizard=fn;
      }}},
      fetch:async(url:string,init:{body?:string,headers?:Record<string,string>})=>{
        const r = await app.inject({url,method:init.body?'POST':'GET',
          headers:{...headers,...init.headers},payload:init.body});
        statuses.push(r.statusCode);
        return new Response(r.body,{status:r.statusCode});
      }
    });
    const wizard = Object.assign(createWizard(false,true),{
      step:7,siteUrl:headers.origin,orgName:'Test Team',orgSlug:'test-team',orgCountry:'India',
      orgEmail:'team@example.test',adminName:'Test Owner',adminEmail:'admin@example.test',
      adminPassword:'TestOnlyPassword123!',adminPasswordConfirm:'TestOnlyPassword123!',updateKeySkip:true
    });
    await wizard.submitInstall();
    assert.deepEqual(statuses,[403,200,200],wizard.installError);
    assert.equal(wizard.step,8);
    assert.equal((await app.inject({url:'/install/csrf'})).statusCode,403);
  } finally {
    await app.close();
    if (previous === undefined) delete process.env.BH_ALLOW_SQLITE_TEST;
    else process.env.BH_ALLOW_SQLITE_TEST=previous;
    fs.rmSync(root,{recursive:true,force:true});
  }
});
