import test from 'node:test';
import assert from 'node:assert/strict';
import {clientAddress, gatewayAddress, workerAddress} from '../server/client-address.mjs';

test('client address keys are canonical and never represent loopback or Worker service addresses',()=>{
  assert.equal(clientAddress('192.0.2.1'),'192.0.2.1');
  assert.equal(clientAddress('::FFFF:192.0.2.1'),'192.0.2.1');
  assert.equal(clientAddress('2001:0DB8:0000:0000:0000:0000:0000:0001'),'2001:db8::1');
  for(const value of [null,undefined,'','shared','localhost','127.0.0.1','127.0.0.2','::1','::',
    '::ffff:7f00:1','0.0.0.0','2a06:98c0:3600::103','10.0.0.999','192.0.2.03','[::1]',
    '192.0.2.1, 192.0.2.2','192.0.2.1:443','2001::db8::1',['192.0.2.1']]){
    assert.equal(clientAddress(value),null,String(value));
  }
});

test('Worker uses its platform metadata, with an explicit gateway address taking precedence',()=>{
  const headers=new Headers({'cf-connecting-ip':'192.0.2.1','x-qiwu-client':'192.0.2.2','x-forwarded-for':'192.0.2.3'});
  for(const cf of [null,undefined,true,'yes',[]])assert.equal(workerAddress({headers,cf},{}),null);
  const edge={cf:{colo:'TEST'},headers};
  assert.equal(workerAddress(edge,{}),'192.0.2.1');
  assert.equal(workerAddress(edge,{QIWU_CLIENT_ADDRESS:'192.0.2.4'}),'192.0.2.4');
  headers.append('cf-connecting-ip','192.0.2.5');
  assert.equal(workerAddress(edge,{}),null);
  headers.delete('cf-connecting-ip');
  assert.equal(workerAddress(edge,{}),null);
});

test('Node only uses the dedicated client field from the local reverse proxy',()=>{
  const headers={'cf-connecting-ip':'192.0.2.1','x-forwarded-for':'192.0.2.2','x-real-ip':'192.0.2.3'};
  assert.equal(gatewayAddress('127.0.0.1',headers),null);
  headers['x-qiwu-client']='192.0.2.4';
  assert.equal(gatewayAddress('127.0.0.1',headers),'192.0.2.4');
  assert.equal(gatewayAddress('192.0.2.5',headers),'192.0.2.5');
  headers['x-qiwu-client']='invalid';
  assert.equal(gatewayAddress('127.0.0.1',headers),null);
});
