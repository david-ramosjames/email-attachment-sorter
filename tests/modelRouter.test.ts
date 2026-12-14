import assert from 'node:assert/strict';
import test from 'node:test';
import { sorterCompletion } from '../src/services/modelRouter.js';

const original = { model:'gpt-4o-mini', temperature:0, max_tokens:400, messages:[],
  response_format:{type:'json_schema' as const,json_schema:{name:'example',schema:{required:['code']}}} };
const response = (content:string, finish_reason='stop') => ({
  choices:[{ finish_reason, message:{ content } }]
});
function stub(run: (body:any)=>any) {
  return { chat:{ completions:{ create:run } } } as any;
}

test('no override and explicit settings keep the original call unchanged', async () => {
  delete process.env.SORTER_MODEL;
  process.env.SORTER_VISION_MODEL = 'gpt-6.1-terra';
  const api = stub(input => { assert.equal(input,original); return response('{}'); });
  await sorterCompletion(api,'text',original);
  await sorterCompletion(api,'explicit',original);
});

test('route text, vision and medical requests with supported parameters',async()=>{
  process.env.SORTER_MODEL='gpt-6-luna';
  process.env.SORTER_MEDICAL_MODEL=process.env.SORTER_VISION_MODEL='gpt-6.1-terra';
  for(const role of ['text','vision','medical'] as const){
    let request:any;
    const result=await sorterCompletion(stub(input=>{request=input;return response(JSON.stringify({code:123}));}),role,original);
    assert.equal(request.model,role==='text'?'gpt-6-luna':'gpt-6.1-terra');
    assert.equal(request.max_completion_tokens,400);
    assert.equal(request.max_tokens,undefined);
    assert.equal(request.temperature,undefined);
    assert.equal(request.reasoning_effort,'none');
    assert.equal(JSON.parse(result.choices[0].message.content!).code,123);
  }
});

test('use original settings once on outage, empty, malformed, missing fields or truncated output',async()=>{
  process.env.SORTER_MODEL='gpt-6-luna';
  for(const first of [null,response(''),response('oops'),response('{}'),response('[]'),response('x','length')]){
    const calls:any[]=[];
    await sorterCompletion(stub(input=>{
      calls.push(input);
      if(calls.length===1){if(!first)throw Error('timeout'); return first;}
      return response('ok');
    }),'text',original);
    assert.equal(calls.length,2);
    assert.equal(calls[1],original);
  }
});

test('no retry on a refusal or content filter',async()=>{
  process.env.SORTER_MODEL='gpt-6-luna';
  let calls=0;
  for(const first of [response('','content_filter'),{choices:[{message:{refusal:'refused'},finish_reason:'stop'}]}]){
    await sorterCompletion(stub(()=>{calls++;return first;}),'text',original);
  }
  assert.equal(calls,2);
});
