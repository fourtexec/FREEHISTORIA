import {factsQuery} from '../shared/facts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import catalog from '../shared/catalog.json' with {type:'json'};
import {gameWorld,worldAt} from '../shared/world.js';
import {readFileSync} from 'node:fs';
import {newGame,playTurn} from '../shared/game.js';
import {batchPrompt} from '../shared/orders.js';
import {buildPayload,providerConfig} from '../shared/provider.js';
import {allowedEndpoint,providerRelay} from '../api/relay.js';

test('annual map, changing polity, composition and legacy save',()=>{
  const first=worldAt(1804,catalog),next=worldAt(1805,catalog);
  assert.ok(first.nations.includes('French Consulate'));assert.ok(!next.nations.includes('French Consulate'));
  assert.ok(next.nations.includes('First French Empire'));
  assert.ok(first.records.find(r=>r.nation==='(Portuguese Empire)').regions.includes('Kingdom of Portugal'));
  assert.equal(worldAt(2500,catalog).mapYear,2026);assert.equal(worldAt(-4800,catalog).mapSource,'basemaps');
  const legacy={...newGame({year:1804,nation:'France'},catalog),mapYear:1800};
  delete legacy.mapSource;
  assert.equal(playTurn(legacy,{action:'diplomacy',target:'Portugal',expectedTurn:0},catalog).relations[0].nation,'Portugal');
});
test('provider protocols keep keys in headers and encode input as data',()=>{
  const cfg={url:'https://test.example/{model}',model:'demo',key:'test-secret'};
  for(const type of ['chat','gemini','anthropic','custom']){
    const prompt='Текст с "кавычками", {{model}} и новой строкой\n';
    const p=buildPayload({...cfg,type,header:'X-Token',prefix:'',path:'answer',template:'{"text":"{{prompt}}"}'},prompt);
    assert.ok(Object.values(p.headers).some(v=>v.includes(cfg.key)));
    assert.ok(!JSON.stringify(p.body).includes(cfg.key));
    if(type==='custom')assert.equal(p.body.text,prompt);
    assert.equal(p.url,'https://test.example/demo');
  }
  const bare=buildPayload({...cfg,type:'chat',key:''},'x');
  assert.equal(bare.headers.Authorization,undefined);
  assert.equal(providerConfig({type:'chat',url:cfg.url,model:'demo'}).key,'');
  const spaced=providerConfig({type:' chat ',url:'  '+cfg.url+'  ',model:' demo '});
  assert.equal(spaced.type,'chat');
  assert.equal(spaced.url,cfg.url);
  assert.equal(spaced.model,'demo');
  assert.equal(buildPayload({...spaced,key:''},'x').url,'https://test.example/demo');
});

test('a round accepts many player orders and passes all of them to the model',()=>{
  const game=newGame({year:2026,nation:'Germany'},catalog);
  const orders=Array.from({length:60},(_,i)=>'Приказ '+i+' '+ 'x'.repeat(180));
  const prompt=batchPrompt(game,orders,catalog);
  assert.ok(prompt.length>8000);
  assert.match(prompt,/Приказ 59/);
  const long=Array.from({length:12},(_,i)=>'Длинный приказ '+i+' '+ 'я'.repeat(980));
  assert.doesNotThrow(()=>batchPrompt(game,long,catalog));
  assert.throws(()=>batchPrompt(game,['x'.repeat(1001)],catalog),/1000 символов/);
});

test('relay accepts public HTTP(S) endpoints and rejects private or unusual ones',()=>{
  assert.equal(allowedEndpoint('https://api.example.org/v1/chat'),true);
  assert.equal(allowedEndpoint('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent'),true);
  assert.equal(allowedEndpoint('http://api.example.org/v1/chat'),true);
  assert.equal(allowedEndpoint('http://127.0.0.1/v1/chat'),false);
  assert.equal(allowedEndpoint('http://localhost/v1/chat'),false);
  assert.equal(allowedEndpoint('http://192.168.1.50/v1/chat'),false);
  assert.equal(allowedEndpoint('http://169.254.169.254/latest/meta-data/'),false);
  assert.equal(allowedEndpoint('http://[::1]/v1/chat'),false);
  assert.equal(allowedEndpoint('http://[::7f00:1]/v1/chat'),false);
  assert.equal(allowedEndpoint('http://[::ffff:127.0.0.1]/v1/chat'),false);
  assert.equal(allowedEndpoint('http://[::ffff:7f00:1]/v1/chat'),false);
  assert.equal(allowedEndpoint('http://[64:ff9b::7f00:1]/v1/chat'),false);
  assert.equal(allowedEndpoint('http://api.example.org:22/v1/chat'),false);
  assert.equal(allowedEndpoint('ftp://api.example.org/v1/chat'),false);
  assert.equal(allowedEndpoint('https://user:pass@api.example.org/v1/chat'),false);
});

test('relay refuses loopback and metadata endpoints before connecting',async()=>{
  for(const url of ['http://127.0.0.1/v1/chat','http://localhost/v1/chat','http://169.254.169.254/latest/meta-data/']){
    await assert.rejects(
      providerRelay({url,headers:{},body:{}}),
      err=>{
        assert.equal(err.status,403);
        assert.ok(!err.message.includes('secret'));
        return true;
      }
    );
  }
});

test('Wikidata RDF uses astronomical years for ancient office terms',()=>{
  assert.match(factsQuery('Q175881',-52),/YEAR\(\?at\)=-51/);
  assert.match(factsQuery('Q175881',-1),/YEAR\(\?at\)=0/);
});

test('each modern start has its own map, regional directory and geometries',()=>{
  for(const year of [2025,2026]){
    const world=worldAt(year,catalog);
    assert.equal(world.mapYear,year);
    assert.equal(world.mapSource,'modern');
    assert.ok(world.provenance.mapDate.startsWith(String(year)));
    assert.ok(world.provenance.directoryDate.startsWith(String(year)));
    const shapeList=JSON.parse(readFileSync(new URL('../web/maps/'+year+'.json',import.meta.url)));
    assert.deepEqual(new Set(shapeList.filter(([name,path])=>name && path.startsWith('M')).map(([name])=>name)),new Set(world.nations));
    const germany=world.records.find(r=>r.qid==='Q183');
    assert.equal(germany.capital,'Berlin');
    assert.equal(germany.regions.length,16);
    assert.equal(world.nations.length,year===2025 ? 258 : 260);
  }
  const old=gameWorld({startYear:2025,mapYear:2024,mapSource:'cliopatria'},catalog);
  assert.equal(old.mapYear,2024);
  assert.equal(old.mapSource,'cliopatria');
});
