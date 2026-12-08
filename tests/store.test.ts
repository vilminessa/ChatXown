import assert from 'node:assert/strict'
import { ConfigStore, mergeDeep } from '../src/main/store'

/* --------------------------- prototype pollution ------------------------- */

const base = { appearance: { fontSize: 15 }, overlay: { clickThrough: true } }

// __proto__ in the patch must not replace the merged object's prototype
const withProto = mergeDeep(
  base,
  JSON.parse('{"__proto__": {"polluted": true}, "appearance": {"fontSize": 20}}')
)
assert.equal((withProto as any).polluted, undefined)
assert.equal(Object.getPrototypeOf(withProto), Object.prototype)
assert.equal(withProto.appearance.fontSize, 20)

// constructor/prototype are dropped at any depth
const nested = mergeDeep(
  base,
  JSON.parse('{"appearance": {"constructor": {"prototype": {"polluted": true}}, "fontSize": 18}}')
)
assert.equal(nested.appearance.fontSize, 18)
assert.equal(Object.prototype.hasOwnProperty.call(nested.appearance, 'constructor'), false)
assert.equal(Object.getPrototypeOf(nested.appearance), Object.prototype)

// a nested __proto__ does not leak into the merged subtree
const deep = mergeDeep(base, JSON.parse('{"overlay": {"__proto__": {"polluted": true}}}'))
assert.equal((deep.overlay as any).polluted, undefined)
assert.equal(Object.getPrototypeOf(deep.overlay), Object.prototype)

// regular data still merges through
const normal = mergeDeep(base, { overlay: { clickThrough: false } })
assert.equal(normal.overlay.clickThrough, false)
assert.equal(normal.appearance.fontSize, 15)

/* ------------------------------ store entry ------------------------------ */

const store = new ConfigStore()
const before = store.get()
const afterProto = store.patch(
  JSON.parse('{"__proto__": {"appearance": {"fontSize": 40}}, "appearance": {"opacity": 0.9}}')
)
assert.equal(afterProto.appearance.fontSize, before.appearance.fontSize)
assert.equal(afterProto.appearance.opacity, 0.9)

// a non-object patch is ignored instead of resetting the config to defaults
const afterString = store.patch('nope')
assert.equal(afterString.version, before.version)
assert.equal(afterString.sources.length, before.sources.length)

console.log('✓ store tests passed')
