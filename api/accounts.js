import {scrypt,createHash,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {captchaService} from './captcha.js';

const derive=promisify(scrypt);
const digest=value=>createHash('sha256').update(value).digest('hex');
const fail=(status,message)=>Object.assign(Error(message),{status});
const defaults={theme:'dark',storage:'server',match:{minYear:'',maxYear:'',billing:'any',seats:1}};

export function matchFilter(input={}){
  const num=value=>value===''||value==null?'':Number(value);
  const x={minYear:num(input.minYear),maxYear:num(input.maxYear),seats:Number(input.seats??1),billing:input.billing??'any'};
  if([x.minYear,x.maxYear].some(v=>v!==''&&(!Number.isInteger(v)||!v||Math.abs(v)>999999)) ||
    (x.minYear!==''&&x.maxYear!==''&&x.minYear>x.maxYear) || !['any','host','free'].includes(x.billing) ||
    !Number.isInteger(x.seats)||x.seats<1||x.seats>15)throw fail(400,'Проверьте годы, оплату и количество свободных мест.');
  return x;
}
const box=value=>value&&typeof value==='object'&&
  typeof value.iv==='string'&&value.iv.length<=64&&/^[A-Za-z0-9+/]+={0,2}$/.test(value.iv)&&
  typeof value.data==='string'&&value.data.length<=16384&&/^[A-Za-z0-9+/]+={0,2}$/.test(value.data);
export function vaultEnvelope(value){
  if(value===null)return null;
  const {v,kdf,wrap,payload}=value&&typeof value==='object'?value:{};
  if(v!==1||!kdf||typeof kdf.salt!=='string'||kdf.salt.length>64||!/^[A-Za-z0-9+/]+={0,2}$/.test(kdf.salt)||
    !Number.isInteger(kdf.iterations)||kdf.iterations<100000||kdf.iterations>1000000||!box(wrap)||!box(payload))
    throw fail(400,'Некорректное хранилище ключа.');
  const envelope={v:1,kdf:{salt:kdf.salt,iterations:kdf.iterations},wrap:{iv:wrap.iv,data:wrap.data},payload:{iv:payload.iv,data:payload.data}};
  if(JSON.stringify(envelope).length>65536)throw fail(413,'Хранилище ключа слишком велико.');
  return envelope;
}
export function accountService(db,folder,captcha=captchaService(db)){
  db.exec(`CREATE TABLE IF NOT EXISTS accounts(id TEXT PRIMARY KEY,login TEXT UNIQUE,username TEXT,salt TEXT,pw TEXT,settings TEXT);
    CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY,account TEXT,expires INTEGER);
    CREATE INDEX IF NOT EXISTS sessions_expires ON sessions(expires);
    CREATE TABLE IF NOT EXISTS auth_limits(scope TEXT PRIMARY KEY,n INTEGER,expires INTEGER);
    CREATE TABLE IF NOT EXISTS vaults(account TEXT PRIMARY KEY,envelope TEXT NOT NULL,updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS account_keys(account TEXT PRIMARY KEY,public TEXT NOT NULL,updated INTEGER NOT NULL);`);
  // Серверная копия ключа больше не используется: удаляем старые колонки и файл.
  const columns=db.prepare('PRAGMA table_info(accounts)').all().map(column=>column.name);
  let migrated=false;
  for(const name of ['provider','provider_version'])if(columns.includes(name)){
    migrated=true;
    try{db.exec(`ALTER TABLE accounts DROP COLUMN ${name}`);}
    catch(err){db.prepare(`UPDATE accounts SET ${name}=NULL`).run();console.error(`Не удалось удалить accounts.${name}:`,err.message);}
  }
  if(migrated){try{db.exec('VACUUM');}catch(err){console.error('Не удалось очистить старые страницы SQLite:',err.message);}}
  try{unlinkSync(join(folder,'provider.key'));}
  catch(err){if(err.code!=='ENOENT')console.error('Не удалось удалить provider.key:',err.message);}
  const user=id=>db.prepare('SELECT * FROM accounts WHERE id=?').get(id);
  function limit(scope,max){
    const now=Date.now();
    db.prepare('DELETE FROM auth_limits WHERE expires<=?').run(now);
    const {n}=db.prepare('INSERT INTO auth_limits VALUES(?,1,?) ON CONFLICT(scope) DO UPDATE SET n=n+1 RETURNING n').get(scope,now+600000);
    if(n>max)throw fail(429,'Слишком много попыток. Попробуйте через 10 минут.');
  }
  function profile(id){
    const row=user(id);
    return {id,username:row.username,settings:JSON.parse(row.settings)};
  }
  async function authenticate(action,body,ip){
    limit('auth:'+ip,40);
    await captcha.verify(body.captcha,ip);
    const name=typeof body.username==='string'?body.username.trim().normalize('NFKC'):'';
    const password=body.password,login=name.toLowerCase();
    if(!/^[\p{L}\p{N}_-]{3,32}$/u.test(name)||typeof password!=='string'||password.length<10||password.length>128)throw fail(400,'Имя должно содержать 3–32 буквы, цифры, дефисы или подчёркивания, пароль — 10–128 символов.');
    const existing=db.prepare('SELECT * FROM accounts WHERE login=?').get(login);
    const salt=action==='login' && existing?existing.salt:randomBytes(16).toString('hex');
    const pw=await derive(password,salt,64);
    let id;
    if(action==='register'){
      id='account:'+randomUUID();
      const result=db.prepare('INSERT OR IGNORE INTO accounts VALUES(?,?,?,?,?,?)').run(id,login,name,salt,pw.toString('hex'),JSON.stringify(defaults));
      if(!result.changes)throw fail(409,'Имя уже занято.');
    }else{
      if(!existing || !timingSafeEqual(pw,Buffer.from(existing.pw,'hex')))throw fail(401,'Неверное имя или пароль.');
      id=existing.id;
    }
    const token='fh_'+randomBytes(32).toString('hex');
    db.prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now());
    db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(digest(token),id,Date.now()+30*86400000);
    return {token,profile:profile(id)};
  }
  function owner(token){
    if(/^fh_[0-9a-f]{64}$/.test(token)){
      const session=db.prepare('SELECT account FROM sessions WHERE hash=? AND expires>?').get(digest(token),Date.now());
      if(session)return session.account;
    }
    throw fail(401,'Требуется вход в аккаунт.');
  }
  function publicKey(id){
    return db.prepare('SELECT public FROM account_keys WHERE account=?').get(id)?.public||null;
  }
  function setPublicKey(id,value){
    if(value===null){
      db.prepare('DELETE FROM account_keys WHERE account=?').run(id);
      return null;
    }
    if(typeof value!=='string'||!/^[A-Za-z0-9_-]{86,88}$/.test(value))throw fail(400,'Некорректный публичный ключ.');
    const bytes=Buffer.from(value,'base64url');
    if(bytes.length!==65||bytes[0]!==4)throw fail(400,'Некорректный публичный ключ.');
    db.prepare('INSERT INTO account_keys VALUES(?,?,?) ON CONFLICT(account) DO UPDATE SET public=excluded.public,updated=excluded.updated')
      .run(id,value,Date.now());
    return value;
  }
  function update(id,body){
    const row=user(id),settings=JSON.parse(row.settings);
    if(body.theme!==undefined){
      if(!['dark','light','system'].includes(body.theme))throw fail(400,'Неизвестная тема.');
      settings.theme=body.theme;
    }
    if(body.storage!==undefined){
      if(!['local','server'].includes(body.storage))throw fail(400,'Неизвестное хранилище.');
      settings.storage=body.storage;
    }
    if(body.match!==undefined)settings.match=matchFilter(body.match);
    db.prepare('UPDATE accounts SET settings=? WHERE id=?').run(JSON.stringify(settings),id);
    return profile(id);
  }
  return {owner,profile,update,authenticate,
    challenge(ip){limit('captcha:'+ip,80);return captcha.issue(ip);},
    logout(token){db.prepare('DELETE FROM sessions WHERE hash=?').run(digest(token));},
    vault(id){
      const row=db.prepare('SELECT envelope FROM vaults WHERE account=?').get(id);
      return row?JSON.parse(row.envelope):null;
    },
    setVault(id,value){
      const envelope=vaultEnvelope(value);
      if(envelope===null){
        db.prepare('DELETE FROM vaults WHERE account=?').run(id);
        db.prepare('DELETE FROM account_keys WHERE account=?').run(id);
      }else db.prepare('INSERT INTO vaults VALUES(?,?,?) ON CONFLICT(account) DO UPDATE SET envelope=excluded.envelope,updated=excluded.updated')
        .run(id,JSON.stringify(envelope),Date.now());
      return envelope;
    },
    publicKey,
    setPublicKey
  };
}
