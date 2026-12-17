import {presetService} from './presets.js';
import {messageStore} from './messages.js';
import {messageText,diplomaticPartner} from '../shared/diplomacy.js';
import {serveSite} from './site.js';
import { biography } from '../shared/person.js';
import { providerRelay } from './relay.js';
import { providerConfig } from '../shared/provider.js';
import { historyService } from './history.js';
import { roomService } from './rooms.js';
import { roomSocketServer } from './websocket.js';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import {isIP} from 'node:net';
import { interpretOrder, interpretSkip, providerOrder, providerOrders, envoyReply, advisorReply } from './advisor.js';
import { ADVISOR_PARTNER } from '../shared/advisor.js';
import {accountService} from './accounts.js';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { newGame, playTurn } from '../shared/game.js';
import {decryptState,decryptText,encryptState,encryptText,requestKey} from './content.js';

const catalog = JSON.parse(readFileSync(new URL('../shared/catalog.json', import.meta.url)));
const folder = resolve(process.env.DATA_DIR || 'data');
mkdirSync(folder, { recursive: true });
const db = new DatabaseSync(resolve(folder, 'campaigns.sqlite'));
db.exec(`PRAGMA journal_mode=WAL;
  CREATE TABLE IF NOT EXISTS campaigns (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL, turn INTEGER NOT NULL, updated INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS campaigns_owner ON campaigns(owner, updated);`);
const history = historyService(db,catalog);
const accounts=accountService(db,folder);
const presets=presetService(db,accounts);
const messages=messageStore(db);
const roomEvents=new EventEmitter();
const rooms = roomService(db, catalog, accounts,messages,roomEvents);
const port = Number(process.env.API_PORT || 8787);
const origins = (process.env.ALLOWED_ORIGINS ?? 'https://fourtexec.site,http://localhost:5173,http://127.0.0.1:5173').split(',').map(s => s.trim());
const fail = (status, message) => Object.assign(new Error(message), { status });
const uuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

async function jsonBody(req,limit=8192) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw fail(415, 'Нужен формат application/json.');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw fail(413, 'Запрос слишком велик.');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw Error();
    return body;
  } catch { throw fail(400, 'Некорректный JSON.'); }
}

const server = http.createServer(async (req, res) => {
  const send = (status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(data === undefined ? undefined : JSON.stringify(data));
  };
  try {
    const origin = req.headers.origin;
    res.setHeader('Vary', 'Origin');
    if (origin) {
      const sameSite=process.env.FREEHISTORIA_WEB==='1' && ['http://','https://'].some(scheme=>origin===scheme+req.headers.host);
      if (!sameSite && !origins.includes(origin)) throw fail(403, 'Адрес панели отсутствует в ALLOWED_ORIGINS.');
      res.setHeader('Access-Control-Allow-Origin', origin);
    }
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Content-Key');
      return send(204);
    }
    const path = new URL(req.url, 'http://localhost').pathname;
    if(process.env.FREEHISTORIA_WEB==='1' && !path.startsWith('/v1/'))return serveSite(req,res,path);
    if (path === '/v1/health' && req.method === 'GET') return send(200, { service: 'FreeHISTORIA', version: 1, freeOrders: Boolean(process.env.OLLAMA_MODEL) });
    const peer=req.socket.remoteAddress||'local';
    const forwarded=req.headers['x-real-ip'];
    const ip=peer===process.env.TRUSTED_PROXY && typeof forwarded==='string' && isIP(forwarded)?forwarded:peer;
    if(path==='/v1/auth/challenge' && req.method==='GET')return send(200,accounts.challenge(ip));
    const auth=/^\/v1\/auth\/(register|login)$/.exec(path);
    if(auth && req.method==='POST')return send(200,await accounts.authenticate(auth[1],await jsonBody(req),ip));
    const route = /^\/v1\/campaigns(?:\/([^/]+)(?:\/(turns|chat|advisor))?)?$/.exec(path);
    const presetRoute=/^\/v1\/presets(?:\/([^/]+)(?:\/(star))?)?$/.exec(path);
    const roomRoute = /^\/v1\/rooms(?:\/([^/]+)(?:\/(start|turns|chat-ai|chat|advisor-ai|advisor|ai|skip|respawn|leave|keys))?)?$/.exec(path);
    const relay = path==='/v1/provider' && req.method==='POST';
    const me=path==='/v1/me',logout=path==='/v1/auth/logout',personalOrder=path==='/v1/me/order',personalChat=path==='/v1/me/chat',personalAdvisor=path==='/v1/me/advisor',vault=path==='/v1/me/vault',accountKey=path==='/v1/me/key';
    const historyRoute=path==='/v1/history' && req.method==='GET';
    const personRoute=/^\/v1\/history\/person\/(Q[1-9]\d*)$/.exec(path);
    const person=personRoute && req.method==='GET' ? personRoute[1] : null;
    if (!route && !presetRoute && !roomRoute && !relay && !me && !logout && !personalOrder && !personalChat && !personalAdvisor && !vault && !accountKey && !historyRoute && !person) throw fail(404, 'Маршрут не найден.');
    const token=(req.headers.authorization||'').replace(/^Bearer /,'');
    if(!req.headers.authorization?.startsWith('Bearer '))throw fail(401,'Требуется вход в аккаунт.');
    const owner=accounts.owner(token);
    const key=requestKey(req);
    if(historyRoute)return send(200,await history(new URL(req.url,'http://localhost').searchParams));
    if(person)return send(200,await biography(person));
    if(presetRoute)return send(200,presets({id:presetRoute[1],op:presetRoute[2],method:req.method,owner,
      input:req.method==='POST'?await jsonBody(req):{},params:new URL(req.url,'http://localhost').searchParams}));
    if(me||logout||personalOrder||personalChat||personalAdvisor||vault||accountKey){
      if(!owner.startsWith('account:'))throw fail(401,'Войдите в аккаунт.');
      if(me && req.method==='GET')return send(200,accounts.profile(owner));
      if(me && req.method==='POST')return send(200,accounts.update(owner,await jsonBody(req,32768)));
      if(logout && req.method==='POST'){accounts.logout(token);return send(200,{ok:true});}
      if(vault && req.method==='GET')return send(200,{envelope:accounts.vault(owner)});
      if(vault && req.method==='POST')return send(200,{envelope:accounts.setVault(owner,(await jsonBody(req,131072)).envelope)});
      if(accountKey && req.method==='GET')return send(200,{publicKey:accounts.publicKey(owner)});
      if(accountKey && req.method==='POST')return send(200,{publicKey:accounts.setPublicKey(owner,(await jsonBody(req,4096)).publicKey)});
      if(personalOrder && req.method==='POST'){
        const {game,order,orders,provider}=await jsonBody(req,1048576);
        if(Array.isArray(orders))return send(200,await providerOrders(providerConfig(provider),game,orders,catalog));
        return send(200,await providerOrder(providerConfig(provider),game,order,catalog));
      }
      if(personalChat && req.method==='POST'){
        const {game,partner,text,transcript,provider}=await jsonBody(req,1048576);
        if(!game||typeof game!=='object'||!Array.isArray(game.relations)||!Array.isArray(game.history))
          throw fail(400,'Некорректный контекст переписки.');
        if(typeof partner!=='string'||!partner.trim())throw fail(400,'Не указана держава.');
        const history=Array.isArray(transcript)?transcript
          .filter(item=>item&&typeof item.sender==='string'&&typeof item.text==='string')
          .slice(-20).map(item=>({sender:item.sender,text:item.text})):[];
        const reply=await envoyReply(game,partner.trim(),messageText(text),history,providerConfig(provider));
        return send(200,{reply});
      }
      if(personalAdvisor && req.method==='POST'){
        const {game,question,transcript,provider}=await jsonBody(req,1048576);
        if(!game||typeof game!=='object'||Array.isArray(game))
          throw fail(400,'Некорректный контекст советника.');
        const history=Array.isArray(transcript)?transcript
          .filter(item=>item&&typeof item.sender==='string'&&typeof item.text==='string')
          .slice(-20).map(item=>({sender:item.sender,text:item.text})):[];
        const cfg=provider!==undefined?providerConfig(provider):null;
        const reply=await advisorReply(game,messageText(question),history,cfg);
        return send(200,{reply});
      }
      throw fail(405,'Метод не поддерживается.');
    }
    if (relay) {
      if(!owner.startsWith('account:'))throw fail(401,'Войдите в аккаунт, чтобы использовать ИИ-провайдера.');
      return send(200, await providerRelay(await jsonBody(req,131072)));
    }
    if (roomRoute) {
      const result = await rooms({id:roomRoute[1],operation:roomRoute[2],method:req.method,owner,key,
        body:req.method==='POST'?await jsonBody(req,65536):{},params:new URL(req.url,'http://localhost').searchParams,since:new URL(req.url,'http://localhost').searchParams.get('since')});
      return send(200,result);
    }
    const [, id, turns] = route;
    const load = id => db.prepare('SELECT state FROM campaigns WHERE id=? AND owner=?').get(id, owner);
    const readCampaign = id => {
      const state=JSON.parse(load(id).state);
      return decryptState(state,key);
    };
    const messageList = (game,partner) => messages.list('solo',id,game.nation,partner)
      .map(entry=>({...entry,text:decryptText(key,entry.text)}));
    if (!id && req.method === 'GET') {
      return send(200, db.prepare(`SELECT id, json_extract(state,'$.nation') AS nation,
        json_extract(state,'$.title') AS title, json_extract(state,'$.date') AS date, updated, json_extract(state,'$.startYear') AS startYear, json_extract(state,'$.year') AS year, turn
        FROM campaigns WHERE owner=? ORDER BY updated DESC`).all(owner));
    }
    if (!id && req.method === 'POST') {
      const body = await jsonBody(req);
      if (body.id !== undefined && (typeof body.id !== 'string' || !uuid.test(body.id))) throw fail(400, 'Некорректный идентификатор кампании.');
      const game = newGame(body, catalog, body.id);
      const existing = load(game.id);
      if (existing) return send(200, readCampaign(game.id));
      const stored=key?encryptState(structuredClone(game),key):game;
      const inserted = db.prepare('INSERT OR IGNORE INTO campaigns VALUES (?,?,?,?,?)').run(game.id, owner, JSON.stringify(stored), 0, Date.now());
      if (!inserted.changes) throw fail(409, 'Идентификатор занят.');
      return send(201, game);
    }
    if (id) {
      if (!turns && req.method === 'DELETE') {
        const removed = db.prepare('DELETE FROM campaigns WHERE id=? AND owner=?').run(id, owner);
        if (removed.changes) messages.remove('solo', id);
        return send(200, { ok: true, id });
      }
      if (!load(id)) throw fail(404, 'Кампания не найдена.');
      if (!turns && req.method === 'GET') return send(200, readCampaign(id));
      if(turns==='chat' && ['GET','POST'].includes(req.method)){
        const game=readCampaign(id);
        const partner=new URL(req.url,'http://localhost').searchParams.get('partner')||'';
        diplomaticPartner(game,partner,catalog);
        if(req.method==='POST'){
          const body=await jsonBody(req),text=messageText(body.text);
          let cfg=null;
          if(body.provider!==undefined)cfg=providerConfig(body.provider);
          const rawBefore=messages.list('solo',id,game.nation,partner);
          const messagesBefore=rawBefore.map(entry=>({...entry,text:decryptText(key,entry.text)}));
          const reply=await envoyReply(game,partner,text,messagesBefore,cfg);
          const rawLatest=messages.list('solo',id,game.nation,partner);
          if(readCampaign(id).turn!==game.turn||rawLatest.at(-1)?.id!==rawBefore.at(-1)?.id)throw fail(409,'Пока делегация готовила ответ, кампания изменилась. Обновите переписку.');
          messages.append('solo',id,game.nation,partner,encryptText(key,text),encryptText(key,reply));
        }
        return send(200,messageList(game,partner));
      }
      if(turns==='advisor' && ['GET','POST'].includes(req.method)){
        const game=readCampaign(id);
        if(req.method==='POST'){
          const body=await jsonBody(req),text=messageText(body.text);
          let cfg=null;
          if(body.provider!==undefined)cfg=providerConfig(body.provider);
          const rawBefore=messages.list('solo',id,game.nation,ADVISOR_PARTNER);
          const historyBefore=rawBefore.map(entry=>({...entry,text:decryptText(key,entry.text)}));
          const reply=await advisorReply(game,text,historyBefore,cfg);
          const rawLatest=messages.list('solo',id,game.nation,ADVISOR_PARTNER);
          if(readCampaign(id).turn!==game.turn||rawLatest.at(-1)?.id!==rawBefore.at(-1)?.id)throw fail(409,'Пока советник готовил ответ, кампания изменилась. Обновите чат.');
          messages.append('solo',id,game.nation,ADVISOR_PARTNER,encryptText(key,text),encryptText(key,reply));
        }
        return send(200,messageList(game,ADVISOR_PARTNER));
      }
      if (turns==='turns' && req.method === 'POST') {
        const body = await jsonBody(req,32768);
        const state = readCampaign(id);
        if (state.turn !== body.expectedTurn) throw fail(409, 'Кампания уже обновлена. Загрузите последний ход.');
        const interpreted = body.action === 'order' ? await interpretOrder(state, body, catalog) : body.action === 'skip' ? await interpretSkip(state, body, catalog) : null;
        const next = playTurn(state, interpreted ? {...body, ...interpreted} : body, catalog);
        const stored=key?encryptState(structuredClone(next),key):next;
        const saved = db.prepare('UPDATE campaigns SET state=?, turn=?, updated=? WHERE id=? AND owner=? AND turn=?')
          .run(JSON.stringify(stored), next.turn, Date.now(), id, owner, body.expectedTurn);
        if (!saved.changes) throw fail(409, 'Кампания уже обновлена.');
        return send(200, next);
      }
    }
    throw fail(405, 'Метод не поддерживается.');
  } catch (err) {
    const internal = err.code && !err.status;
    if (internal) console.error(err);
    send(internal ? 500 : err.status || 400, { error: internal ? 'Внутренняя ошибка сервера.' : err.message });
  }
});
roomSocketServer({server,rooms,accounts,origins});
server.listen(port, process.env.API_HOST || (process.env.FREEHISTORIA_SERVER==='1'?'0.0.0.0':'127.0.0.1'), () => console.log('FreeHISTORIA API listening on port ' + server.address().port));
