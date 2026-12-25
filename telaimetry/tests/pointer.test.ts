import assert from 'node:assert/strict'
import test from 'node:test'
import {cssPoint} from '../src/pointer'

test('native drops land on the same element on both platforms',()=>{
  assert.deepEqual(cssPoint([300,450,false],1.5),[200,300])
  assert.deepEqual(cssPoint([200,300,true],2),[200,300])
  assert.deepEqual(cssPoint([200,300,false],1),[200,300])
})
