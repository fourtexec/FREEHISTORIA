import test from 'node:test';
import assert from 'node:assert/strict';
import {territoryControl} from '../shared/territory.js';

test('solo campaign: members and partial region annexations belong to the player',()=>{
  const game={nation:'France',members:['Germany'],annexedRegions:[
    {from:'Germany',region:'Бавария',turn:1},
    {from:'Italy',region:'Ломбардия',turn:2}
  ]};
  const control=territoryControl(game,[{nation:'Italy',regions:['Ломбардия','Тоскана','Сицилия','Лацио']}]);
  assert.equal(control.owners.get('France'),0);
  assert.equal(control.owners.get('Germany'),0);
  assert.equal(control.partials.has('Germany'),false,'fully annexed nations are painted as a whole');
  assert.deepEqual(control.partials.get('Italy'),[{seat:0,count:1,share:0.25}]);
});

test('room: a fully annexed nation changes owner for every player, including the victim',()=>{
  const game={nation:'Germany',players:[
    {nation:'France',members:['Germany'],annexedRegions:[]},
    {nation:'Germany',members:[],annexedRegions:[],pendingNation:true},
    {nation:'Italy',members:[],annexedRegions:[]}
  ]};
  const control=territoryControl(game,[]);
  assert.equal(control.owners.get('France'),0);
  assert.equal(control.owners.get('Germany'),0);
  assert.equal(control.owners.get('Italy'),2);
  assert.equal(control.partials.has('Germany'),false);
});

test('room: partial annexation remembers which seat took the regions',()=>{
  const records=[{nation:'Germany',regions:['Бавария','Саксония','Гессен','Берлин']}];
  const game={players:[
    {nation:'France',members:[],annexedRegions:[{from:'Germany',region:'Бавария',turn:1}]},
    {nation:'Germany',members:[],annexedRegions:[]},
    {nation:'Italy',members:[],annexedRegions:[{from:'Germany',region:'Гессен',turn:2}]}
  ]};
  const control=territoryControl(game,records);
  assert.equal(control.owners.get('Germany'),1,'the victim still owns the rest of its country');
  assert.deepEqual(control.partials.get('Germany'),[
    {seat:0,count:1,share:0.25},
    {seat:2,count:1,share:0.25}
  ]);
});

test('room: a left or pending seat does not claim its old nation',()=>{
  const game={players:[
    {nation:'France',members:[],annexedRegions:[]},
    {nation:'Germany',members:[],annexedRegions:[],left:true},
    {nation:'Italy',members:[],annexedRegions:[],pendingNation:true}
  ]};
  const control=territoryControl(game,[]);
  assert.equal(control.owners.get('France'),0);
  assert.equal(control.owners.has('Germany'),false);
  assert.equal(control.owners.has('Italy'),false);
});

test('atlas preview without a nation has no owners',()=>{
  const control=territoryControl({mapYear:2026,mapSource:'modern',nation:null},[]);
  assert.equal(control.owners.size,0);
  assert.equal(control.partials.size,0);
});
