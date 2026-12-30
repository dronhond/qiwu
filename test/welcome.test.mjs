import test from 'node:test';
import assert from 'node:assert/strict';
import {entryView} from '../public/welcome.js';

const route=(suffix,user=null)=>entryView(user,new URL('https://example.test/portal/'+suffix));

test('the public tour and ordinary sign-in support a mounted application',()=>{
  assert.equal(route(''),'welcome');
  assert.equal(route('?source=test'),'welcome');
  assert.equal(route('#login'),'login');
  assert.equal(route('#register'),'register');
});

test('guest deep links keep their original context through sign-in',()=>{
  assert.equal(route('#invite=test'),'invitation');
  for(const suffix of ['#documents','?document=test','?qiwu_consent=test','?qiwu_consent=test#codex-access','?document=test#login']){
    assert.equal(route(suffix),'auth');
  }
});

test('signed-in users skip the tour and password changes still take priority',()=>{
  for(const suffix of ['','#register','#login','#invite=test','?document=test','?qiwu_consent=test']){
    assert.equal(route(suffix,{status:'active'}),'workspace');
    assert.equal(route(suffix,{status:'active',mustChangePassword:true}),'auth');
    assert.equal(route(suffix,{status:'disabled'}),'auth');
  }
});
