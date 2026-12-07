'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { initialState, legalMoves } = require('./ludo');

test('initial state creates four tokens for each player', () => {
  const state = initialState(11, 22);
  assert.deepEqual(state.tokens[11], [-1, -1, -1, -1]);
  assert.deepEqual(state.tokens[22], [-1, -1, -1, -1]);
  assert.equal(state.turn_seconds, 15);
});

test('tokens leave the yard only on a six', () => {
  const state = initialState(11, 22);
  assert.deepEqual(legalMoves(state, 11, 5), []);
  assert.deepEqual(legalMoves(state, 11, 6), [0, 1, 2, 3]);
});

test('tokens must finish with an exact roll', () => {
  const state = initialState(11, 22);
  state.tokens[11] = [56, 58, -1, -1];
  assert.deepEqual(legalMoves(state, 11, 2), [0]);
  assert.deepEqual(legalMoves(state, 11, 3), []);
});

test('finished tokens cannot move again', () => {
  const state = initialState(11, 22);
  state.tokens[11] = [58, -1, -1, -1];
  assert.deepEqual(legalMoves(state, 11, 6), [1, 2, 3]);
});
