const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
require('dotenv').config();
const {addressEntries,rememberAddress}=require('../services/addressSuggestionService');
test('address identities dedupe case, Unicode width and spaces, and separate state/city scopes',()=>{
 const a=addressEntries({state_name:' Chhattisgarh ',city:'Ｒａｉｐｕｒ',area_name:' Shankar  Nagar ',vidhan_sabha:'Raipur North'});
 const b=addressEntries({state_name:'chhattisgarh',city:'raipur',area_name:'shankar nagar',vidhan_sabha:'raipur north'});
 assert.deepEqual(a.map(x=>x.identity),b.map(x=>x.identity));
 const other=addressEntries({state_name:'Chhattisgarh',city:'Durg',area_name:'Shankar Nagar',vidhan_sabha:'Raipur North'});
 assert.notEqual(a.find(x=>x.field==='area_name').identity,other.find(x=>x.field==='area_name').identity);
 assert.equal(a.find(x=>x.field==='vidhan_sabha').identity,other.find(x=>x.field==='vidhan_sabha').identity);
 assert.deepEqual(addressEntries({city:'Raipur'}),[]);
 assert.equal(addressEntries({state_name:'CG',area_name:'Mowa'}).length,0);
});
test('saved options use no-op uniqueness rather than duplicate records or reactivation',async()=>{
 const calls=[];await rememberAddress({execute:async(sql,params)=>{calls.push({sql,params});return [{insertId:1}];}}, {state_name:'CG',city:'Raipur'});
 assert.equal(calls.length,1);assert.match(calls[0].sql,/ON DUPLICATE KEY UPDATE id/);
 assert.doesNotMatch(calls[0].sql,/UPDATE.*is_active/s);
});
