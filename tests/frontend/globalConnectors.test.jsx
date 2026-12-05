import { describe, test, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

let nextId = 1
window.electronAPI = { db: {
  setPref: vi.fn().mockResolvedValue(undefined),
  getPref: vi.fn().mockResolvedValue(null),
  upsertCollection: vi.fn(async (_p, c) => ({ ...c, CollectionId: c.CollectionId || `c${nextId++}` })),
  deleteCollection: vi.fn().mockResolvedValue(undefined),
} }
vi.mock('../../src/utils/backend.js', () => ({
  importFiles: vi.fn(), detectFiles: vi.fn(), readSheet: vi.fn(),
  registerFile: vi.fn(), setActiveDirectory: vi.fn(), getActiveDirectory: vi.fn(), fileMeta: vi.fn(),
}))

const api = { current: null }
vi.mock('../../src/platform/companion', () => ({ useCompanion: () => api.current, getCompanion: async () => api.current }))
const { default: useStore } = await import('../../src/store/useStore.js')
const G = await import('../../src/data/globalConnectors.js')
const { default: ConnectorsPane } = await import('../../src/components/ConnectorsPane.jsx')
const { WagoLibrary, WagoUpgradeBanner, wagoNameOf, WagoSuggestion } = await import('../../src/components/GlobalConnectors.jsx')
const { templateParts } = await import('../../src/utils/connectorGroups.js')
const { resetAsked } = await import('../../src/utils/certainty.js')

const PT = (ref, ctl, loc) => ({ PositionTypeRef: ref, ControlTypeRef: ctl, DriverLocation: loc })
function setup(over = {}) {
  useStore.setState({
    projectId: 1, recipes: [], positionUI: {}, ignoredPositionFamilies: [],
    positionTypes: [PT('A01', 'DALI', 'Local to fitting'), PT('A02', 'DALI', 'Remote'), PT('A03', 'SWITCH', 'Local to fitting'), PT('A04', 'DMX', 'Remote')],
    elementTypes: [], localElementTypes: [], psRows: [], etCollections: [], connectorPins: {}, connectorExcludes: {}, connectorFamilies: [],
    past: [], future: [], rsChanges: [], psChanges: [], dbChanges: [], containerETRefs: new Set(),
    ...over,
  })
}

describe('the shipped global templates JSON (n8n rewrites it)', () => {
  test('it parses, is shaped, and ships no superseded code', () => {
    const json = JSON.parse(readFileSync(resolve(process.cwd(), 'src/data/globalTemplates.json'), 'utf8'))
    const c = json.connectors
    expect(c.source.syncedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(Array.isArray(c.templates) && Array.isArray(c.combos) && typeof c.superseded === 'object').toBe(true)
    const keys = new Set(c.templates.map(t => t.key))
    expect(keys.size).toBe(c.templates.length)
    // the keys the suggestion rules and combos name must still be there
    for (const s of G.SUGGESTIONS) for (const k of s.keys) expect(keys.has(k) || c.combos.some(x => x.key === k)).toBe(true)
    for (const t of c.templates) {
      expect(t.name && t.pins && t.site.length && t.driver.length).toBeTruthy()
      for (const p of [...t.site, ...t.driver]) {
        expect(['socket', 'plug', 'sr']).toContain(p.role)
        expect(p.code && p.label).toBeTruthy()
        expect(c.superseded[p.code]).toBeUndefined()
      }
    }
    for (const x of c.combos) for (const k of x.of) expect(keys.has(k)).toBe(true)
    // one ElementType per part, and no two parts of one entry share a ref
    for (const e of G.globalConnectors()) expect(new Set(e.parts.map(G.suggestRef)).size).toBe(e.parts.length)
  })
})

describe('suggestions from control and driver location', () => {
  test('DALI local: 2+3 pin first, 5-pin second; DALI remote: 2-pin; switched: 3-pin; DMX: none', () => {
    const keys = rec => G.suggestConnectors(rec).map(s => s.key)
    expect(keys(PT('x', 'DALI', 'Local to fitting'))).toEqual(['dali-2+3', '5pin-dali-perm'])
    expect(keys(PT('x', 'DALI', 'Integral'))).toEqual(['dali-2+3', '5pin-dali-perm'])
    expect(keys(PT('x', 'DALI', 'Remote'))).toEqual(['2pin-dali'])
    expect(keys(PT('x', 'SWITCH', 'Local to fitting'))).toEqual(['3pin-len'])
    expect(keys(PT('x', 'DMX', 'Local to fitting'))).toEqual([])
    expect(keys(PT('x', '', ''))).toEqual([])
  })
})

describe('the set a recipe carries (UJU4XA)', () => {
  test('most shared parts, then the smallest set; superseded codes count; nothing shared is nothing', () => {
    const keys = codes => G.setInRecipe(codes).map(s => s.key)
    expect(keys(['770-1102', '770-203', '770-503', '770-502/041-000'])).toEqual(['dali-2+3'])
    expect(keys(['770-203'])).toEqual(['3pin-len'])
    expect(keys(['770-243'])).toEqual(['3pin-len'])          // superseded by 770-203
    expect(keys(['XYZ-1'])).toEqual([])
  })

  test('drawer: a DALI-local position wired 3-pin is offered 3-pin, whatever its columns say', () => {
    setup({ psRows: [{ ElementTypeRef: 'ET-3P', ProductCode: '770-203' }],
      recipes: [{ _id: 'w', _row_num: 1, PositionTypeRef: 'A01', ContextType: 'PositionType', ContextRef: 'A01', ElementTypeRef: 'ET-3P', Quantity: 1 }],
      elementTypes: [{ ElementTypeRef: 'ET-3P', Family: 'ET-CONNECTORS' }], connectorFamilies: ['ET-CONNECTORS'] })
    render(<ConnectorsPane posRef="A01" />)
    expect(screen.getByTestId('wago-suggestion')).toHaveTextContent('Suggested: Wago 3-pin LEN')
    expect(screen.getByTestId('wago-suggestion')).toHaveTextContent('from the connectors in this recipe')
  })
})

describe('applying a global template', () => {
  test('makes the ElementTypes, Product Spec rows and one template; again makes nothing; one Undo takes the ETs back', async () => {
    setup()
    let r
    await act(async () => { r = await useStore.getState().applyGlobalConnector('5pin-dali-perm', { posRefs: ['A01'] }) })
    const s = useStore.getState()
    expect(r.created).toEqual(['ET-5PIN-SOCKET', 'ET-5PIN-PLUG', 'ET-5PIN-PLUG-SR'])
    expect(s.psRows.map(p => [p.ElementTypeRef, p.Manufacturer, p.ProductCode])).toEqual([
      ['ET-5PIN-SOCKET', 'WAGO', '770-105'], ['ET-5PIN-PLUG', 'WAGO', '770-215'], ['ET-5PIN-PLUG-SR', 'WAGO', '770-505/023-000']])
    expect(s.etCollections).toHaveLength(1)
    expect(templateParts(s.etCollections[0]).map(p => `${p.section}:${p.ref}`)).toEqual(['position:ET-5PIN-SOCKET', 'internal:ET-5PIN-PLUG', 'internal:ET-5PIN-PLUG-SR'])
    expect(s.connectorPins[s.etCollections[0].CollectionId]).toEqual(['A01'])

    await act(async () => { r = await useStore.getState().applyGlobalConnector('5pin-dali-perm') })
    expect(r.created).toEqual([])
    expect(useStore.getState().etCollections).toHaveLength(1)

    act(() => useStore.getState().undo())
    expect(useStore.getState().elementTypes).toEqual([])
    expect(useStore.getState().psRows).toEqual([])
  })

  test('the 2+3 pair is one template of all eight parts; an ET already on a code is reused', async () => {
    setup({ elementTypes: [{ ElementTypeRef: 'ET-MY-3P-SOCK' }], psRows: [{ ElementTypeRef: 'ET-MY-3P-SOCK', Manufacturer: 'Wago', ProductCode: '770-203' }] })
    let r
    await act(async () => { r = await useStore.getState().applyGlobalConnector('dali-2+3') })
    expect(r.created).not.toContain('ET-3PIN-SOCKET')
    const parts = templateParts(useStore.getState().etCollections[0])
    expect(parts).toHaveLength(8)
    expect(parts.map(p => p.ref)).toContain('ET-MY-3P-SOCK')
  })

  test('a taken ref gets a code-named one instead', () => {
    setup({ elementTypes: [{ ElementTypeRef: 'ET-5PIN-SOCKET' }], psRows: [{ ElementTypeRef: 'ET-5PIN-SOCKET', ProductCode: '770-245' }] })
    const plan = useStore.getState().planGlobalConnector('5pin-dali-perm')
    expect(plan.parts[0]).toMatchObject({ ref: 'ET-CONN-WAGO-770-105', action: 'create' })
  })
})

describe('where it shows', () => {
  test('new project: the library is open, shows fits, and Add makes the template (with its rule)', async () => {
    setup()
    render(<WagoLibrary />)
    expect(screen.getAllByTestId('wago-entry')).toHaveLength(5)
    expect(screen.getAllByTestId('wago-entry')[0]).toHaveTextContent('Wago 2-pin DALI + 3-pin LEN')
    expect(screen.getAllByTestId('wago-entry')[0]).toHaveTextContent('fits 1')
    await act(async () => { fireEvent.click(screen.getAllByTestId('wago-add')[0]) })
    await waitFor(() => expect(screen.getAllByTestId('wago-in-project')).toHaveLength(1))
    const c = useStore.getState().etCollections[0]
    expect(c.Rule.conditions.map(x => x.column)).toContain('ControlTypeRef')
  })

  test('drawer: with nothing in the project to go on, both DALI sets are offered alike; Use pins one, with no rule (#66)', async () => {
    setup()
    render(<ConnectorsPane posRef="A01" />)
    expect(screen.getByTestId('wago-suggestion')).toHaveTextContent('2 Wago sets fit A01 (DALI · local driver)')
    expect(screen.getAllByTestId('wago-option').map(o => o.textContent)).toEqual([
      expect.stringContaining('Wago 2-pin DALI + 3-pin LEN'), expect.stringContaining('Wago 5-pin DALI + perm')])
    await act(async () => { fireEvent.click(screen.getAllByTestId('wago-use')[1]) })
    const s = useStore.getState()
    expect(s.etCollections[0].Name).toBe('Wago 5-pin DALI + perm')
    expect(s.etCollections[0].Rule ?? null).toBeNull()        // the rule is both sets', so neither keeps it
    expect(s.connectorPins[s.etCollections[0].CollectionId]).toEqual(['A01'])
  })

  test('drawer: the set whose codes the position already carries leads (#66)', () => {
    setup({ psRows: [{ ElementTypeRef: 'ET-2P', ProductCode: '770-1102' }, { ElementTypeRef: 'ET-3P', ProductCode: '770-203' }],
      recipes: ['ET-2P', 'ET-3P'].map((ref, i) => ({ _id: `y${i}`, _row_num: 1, PositionTypeRef: 'A01', ContextType: 'PositionType', ContextRef: 'A01', ElementTypeRef: ref, Quantity: 1 })),
      elementTypes: [{ ElementTypeRef: 'ET-2P', Family: 'ET-CONNECTORS' }, { ElementTypeRef: 'ET-3P', Family: 'ET-CONNECTORS' }], connectorFamilies: ['ET-CONNECTORS'] })
    render(<ConnectorsPane posRef="A01" />)
    expect(screen.getByTestId('wago-suggestion')).toHaveTextContent('Suggested: Wago 2-pin DALI + 3-pin LEN')
    expect(screen.getByTestId('wago-suggestion')).toHaveTextContent('A01 has 2 of its parts')
  })

  test('drawer: connectors already here that share no part with a suggested set: no suggestion (UJU4XA)', () => {
    setup({ psRows: [{ ElementTypeRef: 'ET-MY-CONN', ProductCode: 'XYZ-1' }],
      recipes: [{ _id: 'z', _row_num: 1, PositionTypeRef: 'A01', ContextType: 'PositionType', ContextRef: 'A01', ElementTypeRef: 'ET-MY-CONN', Quantity: 1 }],
      elementTypes: [{ ElementTypeRef: 'ET-MY-CONN', Family: 'ET-CONNECTORS' }], connectorFamilies: ['ET-CONNECTORS'] })
    render(<ConnectorsPane posRef="A01" />)
    expect(screen.queryByTestId('wago-suggestion')).toBeNull()
  })

  test('drawer: the set another position is built with leads', async () => {
    setup({ positionTypes: [PT('A01', 'DALI', 'Local to fitting'), PT('A05', 'DALI', 'Local to fitting')] })
    await act(async () => { await useStore.getState().applyGlobalConnector('5pin-dali-perm', { posRefs: ['A05'] }) })
    const c = useStore.getState().etCollections[0]
    const row = (ref, i, inWrapper) => ({ _id: `x${i}`, _row_num: 1, PositionTypeRef: 'A05', ContextType: inWrapper ? 'ElementType' : 'PositionType',
      ContextRef: inWrapper ? 'ET-DL-A05' : 'A05', ElementTypeRef: ref, Quantity: 1 })
    useStore.setState({ recipes: [{ ...row('ET-DL-A05', 'dl'), IsDesign: 'Y' }, ...templateParts(c).map((p, i) => row(p.ref, i, p.section === 'internal'))] })
    render(<ConnectorsPane posRef="A01" />)
    expect(screen.getByTestId('wago-suggestion')).toHaveTextContent('Suggested: Wago 5-pin DALI + perm')
    expect(screen.getByTestId('wago-suggestion')).toHaveTextContent('1 other position uses it')
    fireEvent.click(screen.getByTestId('wago-alt'))
    expect(screen.getByTestId('wago-suggestion')).toHaveTextContent('Suggested: Wago 2-pin DALI + 3-pin LEN')
  })

  test('existing project: a template whose parts are Wago codes is named; superseded codes are offered an upgrade', async () => {
    setup({ psRows: [
      { ElementTypeRef: 'ET-3PIN-SOCKET', ProductCode: '770-243' }, { ElementTypeRef: 'ET-3PIN-SR', ProductCode: '770-503' },
      { ElementTypeRef: 'ET-3PIN-PLUG', ProductCode: '770-253' }, { ElementTypeRef: 'ET-3PIN-PLUG-SR', ProductCode: '770-503/023-000' },
    ] })
    const c = { Name: 'Switched', Ingredients: JSON.stringify([
      { ElementTypeRef: 'ET-3PIN-SOCKET', section: 'position' }, { ElementTypeRef: 'ET-3PIN-SR', section: 'position' },
      { ElementTypeRef: 'ET-3PIN-PLUG', section: 'dl_internal' }, { ElementTypeRef: 'ET-3PIN-PLUG-SR', section: 'dl_internal' }]) }
    expect(wagoNameOf(c, useStore.getState().psRows)).toBe('Wago 3-pin LEN')
    render(<WagoUpgradeBanner />)
    expect(screen.getByTestId('wago-upgrade')).toHaveTextContent('2 ElementTypes use superseded Wago parts')
    fireEvent.click(screen.getByTestId('wago-upgrade-all'))
    const ps = useStore.getState().psRows
    expect(ps.find(r => r.ElementTypeRef === 'ET-3PIN-SOCKET').ProductCode).toBe('770-203')
    expect(ps.find(r => r.ElementTypeRef === 'ET-3PIN-PLUG').ProductCode).toBe('770-213')
    expect(screen.queryByTestId('wago-upgrade')).toBeNull()
  })
})

describe('a companion can serve the library', () => {
  const bundled = JSON.parse(readFileSync(resolve(process.cwd(), 'src/data/globalTemplates.json'), 'utf8')).connectors
  test('a served library replaces the bundle; a malformed one or one missing a rule key is refused', () => {
    const served = { ...bundled, templates: bundled.templates.map(t => t.key === '2pin-dali' ? { ...t, name: 'Served 2-pin' } : t) }
    expect(G.setConnectorLibrary(served)).toBe(true)
    expect(G.globalConnector('2pin-dali').name).toBe('Served 2-pin')
    expect(G.setConnectorLibrary({ ...bundled, templates: bundled.templates.filter(t => t.key !== '2pin-dali') })).toBe(false)
    expect(G.setConnectorLibrary({ templates: 'x' })).toBe(false)
    expect(G.globalConnector('2pin-dali').name).toBe('Served 2-pin')      // still the served one
    expect(G.setConnectorLibrary(null)).toBe(true)
    expect(G.globalConnector('2pin-dali').name).toBe(bundled.templates.find(t => t.key === '2pin-dali').name)
  })

  test('a served combo naming a set still in draft takes its parts from the bundle, not its rule (UJU4XA)', () => {
    const rule = { match: 'all', conditions: [{ column: 'ControlTypeRef', op: 'contains', value: 'DALI' }] }
    const served = { ...bundled, templates: bundled.templates.filter(t => t.key !== '2pin-dali'),
      combos: bundled.combos.map(c => ({ ...c, rule, why: 'DALI' })) }
    expect(G.setConnectorLibrary(served)).toBe(true)
    expect(G.globalConnector('dali-2+3').parts).toHaveLength(8)
    expect(G.suggestConnectors({ ControlTypeRef: 'DALI' }).map(x => x.key)).toEqual(['dali-2+3'])
    G.setConnectorLibrary(null)
  })

  test('served entries carry their own rule: it decides, in the served order', () => {
    const rule = { match: 'all', conditions: [{ column: 'ControlTypeRef', op: 'contains', value: 'DMX' }] }
    const served = { ...bundled, templates: bundled.templates.map(t => t.key === '3pin-len' ? { ...t, rule, why: 'DMX only' } : t) }
    expect(G.setConnectorLibrary(served)).toBe(true)
    expect(G.suggestConnectors({ ControlTypeRef: 'DMX' }).map(x => [x.key, x.why])).toEqual([['3pin-len', 'DMX only']])
    expect(G.suggestConnectors({ ControlTypeRef: 'DALI', DriverLocation: 'Local to fitting' })).toEqual([])
    G.setConnectorLibrary(null)
  })
})

describe('in the recipe editor', () => {
  const lib = JSON.parse(readFileSync(resolve(process.cwd(), 'src/data/globalTemplates.json'), 'utf8')).connectors
  const row = (p, ref) => ({ _id: `${p}${ref}`, _row_num: 1, PositionTypeRef: p, ContextType: 'PositionType', ContextRef: p, ElementTypeRef: ref, Quantity: 1 })
  test('shown only where this project\'s recipes already use connectors; purple and sourced when served', () => {
    setup({ library: { connectors: lib } })
    const { unmount } = render(<WagoSuggestion posRef="A01" inRecipe />)
    expect(screen.queryByTestId('wago-suggestion')).toBeNull()          // no recipe uses a connector: stay quiet
    unmount()
    setup({ recipes: [row('A02', 'ET-5PIN-SOCKET')], library: { connectors: lib } })
    render(<WagoSuggestion posRef="A01" inRecipe />)
    const card = screen.getByTestId('wago-suggestion')
    expect(card).toHaveClass('companion-card')
    expect(card).toHaveAttribute('data-source', 'companion')
    expect(screen.getByTestId('report-suggestion')).toBeInTheDocument()
  })
  test('a bundled library is an app suggestion', () => {
    setup({ recipes: [row('A02', 'ET-5PIN-SOCKET')], library: {} })
    render(<ConnectorsPane posRef="A01" />)
    expect(screen.getByTestId('wago-suggestion')).toHaveAttribute('data-source', 'app')
  })
})

describe('checking a served set', () => {
  const lib = JSON.parse(readFileSync(resolve(process.cwd(), 'src/data/globalTemplates.json'), 'utf8')).connectors
  const row = (p, ref) => ({ _id: `${p}${ref}`, _row_num: 1, PositionTypeRef: p, ContextType: 'PositionType', ContextRef: p, ElementTypeRef: ref, Quantity: 1 })
  function served(votes) {
    resetAsked(); localStorage.clear()
    const withVotes = { ...lib, templates: lib.templates.map(t => ({ ...t, votes })), combos: (lib.combos || []).map(c => ({ ...c, votes })) }
    G.setConnectorLibrary(withVotes)
    api.current = { features: new Set(['checks']), shareOutcomes: vi.fn(async () => ({ stored: 1 })) }
    const applyGlobalConnector = vi.fn(async () => {})
    setup({ recipes: [row('A02', 'ET-5PIN-SOCKET')], library: { connectors: withVotes }, projectNumber: '7900', applyGlobalConnector })
    render(<WagoSuggestion posRef="A01" />)
    return applyGlobalConnector
  }
  afterEach(() => { G.setConnectorLibrary(null); api.current = null })

  test('a set someone said was wrong halts Use; Yes uses it and votes', async () => {
    const apply = served({ yes: 1, no: 1, origins: 2, openNo: true })
    await act(async () => { fireEvent.click(screen.getAllByTestId('wago-use')[0]) })
    expect(apply).not.toHaveBeenCalled()
    expect(screen.getByText(/your input helps future projects/)).toBeInTheDocument()
    expect(screen.queryByLabelText('Right code')).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Yes, it's right/ })) })
    expect(apply).toHaveBeenCalled()
    expect(api.current.shareOutcomes.mock.calls[0][1][0]).toMatchObject({ kind: 'connector', outcome: 'confirmed' })
  })

  test('an unchallenged set is used at once, then asked with a chip', async () => {
    const apply = served({ yes: 0, no: 0, origins: 0, openNo: false })
    await act(async () => { fireEvent.click(screen.getAllByTestId('wago-use')[0]) })
    expect(apply).toHaveBeenCalled()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'No, this is wrong' })) })
    expect(api.current.shareOutcomes.mock.calls[0][1][0]).toMatchObject({ kind: 'connector', outcome: 'rejected', final: null })
  })
})

describe('a set the recipe already carries in full is not suggested (DE8EZ8)', () => {
  // A06m on 5642: every part of 2-pin DALI + 3-pin LEN, site side on the position, driver side in its wrapper.
  const A06M = [
    ['ET-2PIN-DALI-SOCKET', '770-1102', 'P'], ['ET-2PIN-DALI-SR-SOCKET', '770-502/041-000', 'P'],
    ['ET-3PIN-MAINS-SOCKET', '770-203', 'P'], ['ET-3PIN-MAINS-SR', '770-503', 'P'],
    ['ET-2PIN-DALI-PLUG', '770-1112', 'W'], ['ET-2PIN-DALI-SR-PLUG', '770-502/042-000', 'W'],
    ['ET-3PIN-MAINS-PLUG', '770-213', 'W'], ['ET-3PIN-MAINS-SR-PLUG', '770-503/023-000', 'W'],
  ]
  const codes = A06M.map(([, c]) => c)
  const served = JSON.parse(readFileSync(resolve(process.cwd(), 'tests/frontend/fixtures/de8ez8-served-connectors.json'), 'utf8')).connectors
  function a06m() {
    const row = ([ref, , where], i) => ({ _id: `a${i}`, _row_num: 1, PositionTypeRef: 'A01',
      ContextType: where === 'W' ? 'ElementType' : 'PositionType', ContextRef: where === 'W' ? 'ET-DL-A01' : 'A01', ElementTypeRef: ref, Quantity: 1 })
    setup({ psRows: A06M.map(([ref, code]) => ({ ElementTypeRef: ref, ProductCode: code })),
      recipes: [{ _id: 'dl', _row_num: 1, PositionTypeRef: 'A01', ContextType: 'PositionType', ContextRef: 'A01', ElementTypeRef: 'ET-DL-A01', IsDesign: 'Y', Quantity: 1 },
        ...A06M.map(row)],
      elementTypes: A06M.map(([ref]) => ({ ElementTypeRef: ref, Family: 'ET-CONNECTORS' })), connectorFamilies: ['ET-CONNECTORS'] })
  }
  afterEach(() => { G.setConnectorLibrary(null) })

  test('setInRecipe says when every part of the set is there', () => {
    expect(G.setInRecipe(codes)).toEqual([expect.objectContaining({ key: 'dali-2+3', complete: true })])
    expect(G.setInRecipe(['770-1102', '770-203'])).toEqual([expect.objectContaining({ key: 'dali-2+3', complete: false })])
  })

  test('the library served on 2026-11-18 (2pin-dali swapped to Remote CC) no longer mislabels it 3-pin LEN', () => {
    expect(G.setConnectorLibrary(served)).toBe(true)
    // That library has no 2-pin DALI parts at all, so the mains half is the best match; the card must still stay away.
    expect(G.setInRecipe(codes)).toEqual([expect.objectContaining({ key: '3pin-len', complete: true })])
    a06m()
    useStore.setState({ library: { connectors: served } })
    render(<ConnectorsPane posRef="A01" />)
    expect(screen.queryByTestId('wago-suggestion')).toBeNull()
  })

  test('drawer and recipe editor: no card for a full set; a partial one is still offered', () => {
    a06m()
    const { unmount } = render(<ConnectorsPane posRef="A01" />)
    expect(screen.queryByTestId('wago-suggestion')).toBeNull()
    unmount()
    const r2 = render(<WagoSuggestion posRef="A01" inRecipe />)
    expect(screen.queryByTestId('wago-suggestion')).toBeNull()
    r2.unmount()
    useStore.setState({ recipes: useStore.getState().recipes.filter(r => r.ElementTypeRef !== 'ET-3PIN-MAINS-PLUG') })
    render(<ConnectorsPane posRef="A01" />)
    expect(screen.getByTestId('wago-suggestion')).toHaveTextContent('Suggested: Wago 2-pin DALI + 3-pin LEN')
  })
})
