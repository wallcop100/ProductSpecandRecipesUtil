/**
 * globalConnectors.js — the company's Wago connector set-ups as GLOBAL connector templates.
 *
 * The data is globalTemplates.json (`connectors`), copied from the company wiki (Lighting
 * Manufacturing - Wago plugs) and rewritten by an n8n job when the page changes; see
 * docs/global-connector-templates.md. Only the page's CURRENT parts ship; superseded codes
 * are listed so an existing project's old parts are recognised, never offered.
 *
 * One ElementType per Wago part. Site side (socket) parts go in the position section, driver
 * side (plug) parts inside the wrapper, as a project template's Ingredients do.
 *
 * suggestConnectors(rec) picks the templates that fit a position, from precedent (project
 * 4343: DALI with a local driver used 5-pin, DALI with a remote driver 2-pin, switched /
 * phase / local control 3-pin). DALI with a local driver is usually run as 2+3 core cable,
 * so the 2-pin DALI + 3-pin LEN pair comes first and 5-pin second. Pure.
 */
import { POSITION, INTERNAL } from '../utils/recipePresence'
import { ruleMatchesRecord } from '../utils/templateRules'
import GLOBAL from './globalTemplates.json'

const norm = s => String(s ?? '').trim().toUpperCase().replace(/\s+/g, '')
export const WAGO = 'WAGO'

/** Every template and combo the library offers: { key, name, note, parts: [{ code, role, side, label }] }. */
export function globalConnectors() {
  const byKey = new Map(WAGO_TEMPLATES.map(t => [t.key, t]))
  const expand = t => [
    ...t.site.map(p => ({ ...p, side: 'site', pins: t.pins, variant: t.variant || '' })),
    ...t.driver.map(p => ({ ...p, side: 'driver', pins: t.pins, variant: t.variant || '' })),
  ]
  const singles = WAGO_TEMPLATES.map(t => ({ key: t.key, name: t.name, note: t.note || '', of: [t.key], parts: expand(t) }))
  const combos = WAGO_COMBOS.filter(c => c.of.every(k => byKey.has(k)))
    .map(c => ({ key: c.key, name: c.name, note: c.note || '', of: c.of, parts: c.of.flatMap(k => expand(byKey.get(k))) }))
  return [...combos, ...singles]
}

export const globalConnector = key => globalConnectors().find(g => g.key === key) || null

/** The recipe section a part sits in. */
export const sectionOf = part => (part.side === 'driver' ? INTERNAL : POSITION)

/**
 * The ElementType ref a new part gets: ET-<pins>PIN[-<variant>]-<SOCKET|PLUG>[-SR]. A strain
 * relief is named for its side, so the site and driver reliefs of one set never share a ref.
 */
export function suggestRef(part) {
  const end = part.side === 'driver' ? 'PLUG' : 'SOCKET'
  return ['ET', `${part.pins}PIN`, part.variant, end, part.role === 'sr' ? 'SR' : null].filter(Boolean).join('-')
}

/** A part's ElementType name: "Wago 770-105 5-pin socket". */
export const partName = part => `Wago ${part.code} ${part.label}`

/** The current code a superseded one became, or null. */
export const supersededBy = code => WAGO_SUPERSEDED[norm(code)] || WAGO_SUPERSEDED[String(code ?? '').trim()] || null

/** Is this code one the library knows (current or superseded)? */
export function isWagoCode(code) {
  const c = norm(code)
  if (!c) return false
  if (Object.keys(WAGO_SUPERSEDED).some(k => norm(k) === c)) return true
  return WAGO_TEMPLATES.some(t => [...t.site, ...t.driver].some(p => norm(p.code) === c))
}

/**
 * Which library entry a set of part codes is, if any — superseded codes read as their
 * replacements. codes: [{ code, section }]. → the entry or null.
 */
export function recogniseCodes(codes) {
  const key = list => list.map(x => `${x.section}|${norm(x.code)}`).sort().join(';')
  const have = key(codes.map(c => ({ section: c.section, code: supersededBy(c.code) || c.code })))
  if (!have) return null
  return globalConnectors().find(g => key(g.parts.map(p => ({ section: sectionOf(p), code: p.code }))) === have) || null
}

/**
 * The library set a recipe's connector codes belong to: the one sharing most of them, then the one
 * with fewest parts of its own (770-203 alone is 3-pin LEN, not 2+3). → [{ key, name, why, rule: null, complete }] | []
 * What the recipe carries decides, never the position's columns (UJU4XA). `complete`: the recipe already
 * has every part of it, so there is nothing to suggest (DE8EZ8).
 */
export function setInRecipe(codes) {
  const have = new Set([...codes].map(c => norm(supersededBy(c) || c)))
  if (!have.size) return []
  const scored = globalConnectors().map(g => ({ g, n: g.parts.filter(p => have.has(norm(p.code))).length }))
    .filter(x => x.n).sort((a, b) => b.n - a.n || a.g.parts.length - b.g.parts.length)
  const top = scored[0]
  return top ? [{ key: top.g.key, name: top.g.name, why: 'from the connectors in this recipe', rule: null, complete: top.n === top.g.parts.length }] : []
}

/**
 * suggestConnectors(rec) → [{ key, name, why, rule }], best first. rec is a position's
 * record (templateRules.templateRecords): its DesignDB columns.
 */
export function suggestConnectors(rec) {
  if (!rec) return []
  const out = []
  // A served library says where each entry is suggested (`rule`, `why`), in its own order; the bundle uses SUGGESTIONS.
  const served = [...WAGO_COMBOS, ...WAGO_TEMPLATES].some(e => e.rule)
  const rules = served
    ? [...WAGO_COMBOS, ...WAGO_TEMPLATES].filter(e => e.rule).map(e => ({ why: e.why || e.name, keys: [e.key], rule: e.rule }))
    : SUGGESTIONS
  for (const s of rules) {
    if (!ruleMatchesRecord(s.rule, rec)) continue
    for (const key of s.keys) {
      const g = globalConnector(key)
      if (g && !out.some(o => o.key === key)) out.push({ key, name: g.name, why: s.why, rule: s.rule })
    }
  }
  return out
}

const cond = (column, op, value = '') => ({ column, op, value })
const DALI = cond('ControlTypeRef', 'contains', 'DALI')
const REMOTE = cond('DriverLocation', 'contains', 'remote')
const NOT_REMOTE = cond('DriverLocation', 'notContains', 'remote')
const HAS_DRIVER_LOCATION = cond('DriverLocation', 'isNotEmpty')

/** From precedent; the first rule that matches decides, in this order. */
export const SUGGESTIONS = [
  { why: 'DALI · local driver', keys: ['dali-2+3', '5pin-dali-perm'], rule: { match: 'all', conditions: [DALI, HAS_DRIVER_LOCATION, NOT_REMOTE] } },
  { why: 'DALI · remote driver', keys: ['2pin-dali'], rule: { match: 'all', conditions: [DALI, REMOTE] } },
  { why: 'switched / phase · local driver', keys: ['3pin-len'],
    rule: { match: 'all', conditions: [cond('ControlTypeRef', 'isNotEmpty'), cond('ControlTypeRef', 'notContains', 'DALI'), cond('ControlTypeRef', 'notContains', 'DMX'), HAS_DRIVER_LOCATION, NOT_REMOTE] } },
]

// The library is the bundled JSON until a companion serves one (`connectors`), then that one.
let C = GLOBAL.connectors
export let WAGO_PAGE = C.source
export let WAGO_TEMPLATES = C.templates
export let WAGO_COMBOS = C.combos
export let WAGO_SUPERSEDED = C.superseded

/**
 * Use a served library in place of the bundled one. Refused (→ false) unless it is shaped like the
 * bundle and still has every key the suggestion rules name, so a bad answer leaves the bundle in use.
 * `null` goes back to the bundle.
 */
export function setConnectorLibrary(block) {
  const b = block ?? GLOBAL.connectors
  if (!Array.isArray(b?.templates) || (b.combos && !Array.isArray(b.combos))) return false
  const keys = new Set(b.templates.map(t => t?.key).concat((b.combos || []).map(c => c?.key)))
  const ok = b.templates.every(t => t?.key && Array.isArray(t.site) && Array.isArray(t.driver))
    && (b.templates.some(t => t.rule) || (b.combos || []).some(c => c.rule) || SUGGESTIONS.every(sg => sg.keys.every(k => keys.has(k))))
  if (!ok) return false
  // A served combo can name a set that is still a draft there (2pin-dali, UJU4XA): take its parts from the bundle, never its rule.
  const missing = (b.combos || []).flatMap(c => c.of || []).filter(k => !keys.has(k))
  const filled = GLOBAL.connectors.templates.filter(t => missing.includes(t.key)).map(({ rule, why, ...t }) => t)    
  C = { combos: [], superseded: {}, source: {}, ...b, templates: [...b.templates, ...filled] }
  WAGO_PAGE = C.source; WAGO_TEMPLATES = C.templates; WAGO_COMBOS = C.combos; WAGO_SUPERSEDED = C.superseded
  return true
}
