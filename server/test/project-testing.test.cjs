const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { mkdtemp, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const processModule = require('../dist/ai/project-process');
const { readTestPlan, ProjectTestingService, testReportMarkdown } = require('../dist/ai/project-testing.service');
const { iterationPlan } = require('../dist/ai/project.graph');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');

const cases = ['R1','R2'].map((id,i)=>({ id, requirement:`需求 ${id}`, description:`验收 ${i+1}`, file:`tests/${id}.spec.ts` }));
const files = [
  {path:'package.json', content:JSON.stringify({ scripts:{dev:'vite',build:'vite build',test:'playwright test'},devDependencies:{'@playwright/test':'1.56.1'} })},
  {path:'README.md',content:'说明'},
  {path:'playwright.config.ts',content:'export default {}'},
  {path:'SPROUT_TEST_PLAN.json',content:JSON.stringify({cases,uncovered:['支付接入需人工验收']})},
  ...cases.map(item=>({path:item.file,content:'test source'})),
];

async function simulated(mode, check) {
  const original = processModule.projectProcess;
  const commands = [];
  const directory = await mkdtemp(join(tmpdir(),'sprout-runner-'));
  const abort = new AbortController();
  processModule.projectProcess = async (command,args,options) => {
    commands.push({command,args,options});
    if (args.includes('info') && mode === 'engine') return {code:1,output:'unavailable'};
    if (args.includes('install') && mode === 'install') return {code:1,output:'install failed'};
    if (args.includes('rebuild') && mode === 'native') return {code:1,output:'missing native binding'};
    if (args.includes('build') && mode === 'cancel') { abort.abort(); throw abort.signal.reason; }
    if (args.includes('build') && mode === 'build') return {code:1,output:'compile error'};
    if (args.includes('--reporter=json')) {
      const second = args.includes('tests/R2.spec.ts');
      const stats = {expected:1,unexpected:0,skipped:0,flaky:0};
      if (second && mode === 'zero') stats.expected=0;
      if (second && mode === 'skipped') stats.skipped=1;
      if (second && mode === 'failed') {stats.expected=0;stats.unexpected=1;}
      return {code:second && mode === 'failed' ? 1 : 0, output:JSON.stringify({stats})};
    }
    return {code:0,output:'ok'};
  };
  try {
    const runner = new ProjectTestingService({dataDirectory:directory});
    if (mode === 'cancel') await assert.rejects(runner.run(directory,files,abort.signal,async()=>{}));
    else await check(await runner.run(directory,files,abort.signal,async()=>{}),commands);
    if (!['engine'].includes(mode)) assert.ok(commands.some(item=>item.args.includes('rm')), 'container cleanup always runs');
  } finally {processModule.projectProcess=original;await rm(directory,{recursive:true,force:true});}
}

describe('Generated functional test execution and reporting',()=>{
  it('preserves Chinese Git source even when UTF-8 characters span output chunks',async()=>{
    const original=childProcess.spawn;
    childProcess.spawn=()=>{
      const child=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.stdin=new EventEmitter();child.kill=()=>{};
      child.stdin.end=()=>queueMicrotask(()=>{
        const content=Buffer.from('中文源码 🌱\n');
        for(let i=0;i<content.length;i++)child.stdout.emit('data',content.subarray(i,i+1));
        child.emit('close',0);
      });
      return child;
    };
    try { assert.equal((await processModule.projectProcess('git',['show','HEAD:src/main.ts'])).output,'中文源码 🌱\n'); }
    finally {childProcess.spawn=original;}
  });
  it('requires real independent scripts and a runnable test configuration',()=>{
    assert.equal(readTestPlan(files).cases.length,2);
    for (const candidate of [files.filter(file=>file.path!=='playwright.config.ts'),files.filter(file=>file.path!==cases[0].file),files.map(file=>file.path==='SPROUT_TEST_PLAN.json'?{...file,content:JSON.stringify({cases:[cases[0],cases[0]],uncovered:[]})}:file)]) {
      assert.throws(()=>readTestPlan(candidate),error=>error.code==='INVALID_TEST_PLAN');
    }
  });
  it('builds and executes each requirement in a separate Playwright invocation',async()=>{
    await simulated('passed',(report,commands)=>{
      assert.equal(report.status,'passed');
      assert.equal(report.cases.every(item=>item.status==='passed'),true);
      assert.equal(commands.filter(item=>item.args.includes('--reporter=json')).length,2);
      assert.ok(commands.findIndex(item=>item.args.includes('disconnect')) < commands.findIndex(item=>item.args.includes('build')));
      const create = commands.find(item=>item.args.includes('create')).args;
      assert.ok(create.includes('--read-only')); assert.ok(create.includes('no-new-privileges'));
      assert.ok(commands.every(item=>!JSON.stringify(item.options).includes('apiKey')));
      const markdown=testReportMarkdown(report,'a'.repeat(40));
      assert.match(markdown,/支付接入需人工验收/);assert.match(markdown,/tests\/R1.spec.ts/);
    });
  });
  for (const mode of ['failed','zero','skipped','build']) it(`does not claim success for ${mode} results`,async()=>{
    await simulated(mode,report=>{
      assert.equal(report.status,'failed');
      if(mode!=='build') { assert.equal(report.cases[0].status,'passed'); assert.equal(report.cases[1].status,'failed'); }
      else assert.equal(report.build.status,'failed');
    });
  });
  it('stops before build and tests when native dependency reconstruction fails',async()=>{
    await simulated('native',(report,commands)=>{
      assert.equal(report.status,'blocked');assert.match(report.build.message,/原生依赖/);
      assert.ok(!commands.some(item=>item.args.includes('build') || item.args.includes('--reporter=json')));
    });
  });
  for (const mode of ['engine','install']) it(`marks tests blocked when ${mode} is unavailable`,async()=>{
    await simulated(mode,report=>{assert.equal(report.status,'blocked');assert.ok(report.cases.every(item=>item.status==='blocked'));assert.match(testReportMarkdown(report),/未执行 \/ 受阻/);});
  });
  it('cancels execution and still removes its container',async()=>{await simulated('cancel');});
  it('preserves unspecified files and handles explicit deletion in iteration plans',()=>{
    const parsed=iterationPlan(JSON.stringify({name:'sample',architecture:'feature',files:[{path:'tests/R2.spec.ts',purpose:'删除旧验收',action:'delete'},{path:'tests/R1.spec.ts',purpose:'更新回归',action:'write'}]}),files,'frontend','sample');
    assert.ok(parsed.keep.has('package.json'));assert.ok(!parsed.keep.has('tests/R1.spec.ts'));
    assert.ok(!parsed.plan.files.some(file=>file.path==='tests/R2.spec.ts'));
    assert.throws(()=>iterationPlan(JSON.stringify({name:'sample',architecture:'feature',files:[{path:'../escape',purpose:'bad',action:'write'}]}),files,'frontend','sample'));
  });
});
