import {gameWorld} from './world.js';

export function messageText(value){
  if(typeof value!=='string'||!value.trim()||value.trim().length>1000)throw Error('Введите сообщение от 1 до 1000 символов.');
  return value.trim();
}
export function diplomaticPartner(game,partner,catalog){
  if(partner===game.nation||game.members.includes(partner)||!gameWorld(game,catalog).nations.includes(partner))throw Error('Выберите независимую державу.');
  return partner;
}
