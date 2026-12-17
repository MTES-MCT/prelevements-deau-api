import test from 'ava'
import {withNativeParameters} from '../native-list-parameters.js'

const declaration = {type: 'reunion_multi_param', dataSourceType: 'SPREADSHEET'}
const native = (parameter, unit, commentaire) => ({
  flowType: 'PRELEVEMENT', _count: {chunkValues: 1}, metadata: {nativeTemporal: true, parameter, unit, commentaire}
})

test('la turbidité utilise seulement les symboles reconnus et garde les unités distinctes', t => {
  const source = {type: 'DECLARATION', chunks: [
    native('turbidité', 'autre', 'NTU'), native('turbidité', 'autre', ' NTU '), native('turbidité', '', 'FNU'),
    native('turbidité', null, 'NFU'), native('turbidité', 'FAU', 'NTU'), native('turbidité', 'autre', 'calcul en NTU'),
    native('pH', 'autre', 'NTU'), native('température', 'degrés Celsius'), native('température', '°C')
  ]}
  const {nativeParameters} = withNativeParameters(source, declaration)
  const units = parameter => nativeParameters.filter(m => m.parameter === parameter).map(m => m.unit).sort()
  t.deepEqual(units('turbidité'), ['FAU', 'FNU', 'NFU', 'NTU', 'autre'])
  t.deepEqual(units('pH'), ['autre'])
  t.deepEqual(units('température'), ['degrés Celsius', '°C'])
  t.false(JSON.stringify(nativeParameters).includes('calcul en NTU'))
})

test('les fichiers classiques reprennent les paramètres déclarés visibles sans les volumes déduits des index', t => {
  const file = {...declaration, type: 'template-file'}
  const chunk = {pointPrelevementId: 'visible', flowType: 'PRELEVEMENT', _count: {chunkValues: 3}, chunkValues: [
    {valueKind: 'DECLARED', metricTypeCode: 'index', unit: 'm3'},
    {valueKind: 'COMPUTED', metricTypeCode: 'volume', unit: 'm3'},
    {valueKind: 'DECLARED', metricTypeCode: 'conductivité', unit: 'µS/cm'}
  ]}
  const source = {type: 'DECLARATION', chunks: [chunk, {...chunk, pointPrelevementId: 'other', flowType: 'REJET'}]}
  t.deepEqual(withNativeParameters(source, file, {readablePointIds: new Set(['visible'])}).nativeParameters,
    [{parameter: 'conductivité', flowType: 'PRELEVEMENT', unit: 'µS/cm'}, {parameter: 'index', flowType: 'PRELEVEMENT', unit: 'm3'}])
  t.is(withNativeParameters(source, {...file, dataSourceType: 'MANUAL'}), source)
  t.is(withNativeParameters(source, {...file, type: 'quick-declaration'}), source)
  t.is(withNativeParameters(source, {...file, withdrawnAt: new Date()}), source)
  t.falsy(withNativeParameters({...source, type: 'API'}, file).nativeParameters)
})
