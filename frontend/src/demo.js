// In-memory implementation for the static GitHub Pages build only.
import Papa from 'papaparse'

const uploads = []
const alerts = []
const results = new Map()
let ready

async function resource(name) {
  const response = await fetch(import.meta.env.BASE_URL + name)
  if (!response.ok) throw Error('Could not load ' + name + '. Reload to retry.')
  return response
}

async function initialize() {
  const [metadata, forest, sample] = await Promise.all(
    ['model.json', 'forest.bin', 'sample_flows.csv'].map(resource))
  const info = await metadata.json()
  const stream = forest.body.pipeThrough(new DecompressionStream('gzip'))
  const nodes = new Float64Array(await new Response(stream).arrayBuffer())
  const model = { info, nodes }
  analyze(model, await sample.text(), 'sample_flows.csv')
  return model
}

function predict({ info, nodes }, features) {
  const votes = new Float64Array(info.classes.length)
  const width = votes.length + 3
  for (const root of info.roots) {
    let i = root * width
    while (nodes[i]) {
      i = features[nodes[i] - 1] <= nodes[i + 1] ? i + width : nodes[i + 2] * width
    }
    for (let j = 0; j < votes.length; j++) votes[j] += nodes[i + 3 + j]
  }
  const best = Math.max(...votes)
  return { label: info.classes[votes.indexOf(best)], confidence: best / info.roots.length }
}

function analyze(model, text, filename) {
  const { feature_columns, medians } = model.info
  const { data, errors } = Papa.parse(text, { skipEmptyLines: 'greedy', delimiter: ',', preview: 5002 })
  if (errors.length || !data.length) throw Error('Invalid CSV file.')
  const headers = data.shift().map(h => h.trim())
  const indices = feature_columns.map(name => headers.indexOf(name))
  if (indices.includes(-1)) throw Error('Missing required column: ' + feature_columns[indices.indexOf(-1)])
  if (data.length > 5000 || alerts.length > 20000 || uploads.length >= 20)
    throw Error('Demo limit reached. Use at most 5,000 rows per file and reload to reset history.')
  const id = uploads.length + 1
  const created_at = new Date().toISOString()
  const rows = [], pending = [], class_counts = {}
  let invalid_cells = 0
  data.forEach((row, row_index) => {
    if (row.length !== headers.length) throw Error('Invalid column count at row ' + row_index)
    let valid = false
    const values = indices.map((column, j) => {
      const cell = row[column].trim()
      const value = cell ? Math.fround(Number(cell)) : NaN
      if (Number.isFinite(value)) {
        valid = true
        return value
      }
      if (cell && Number.isNaN(value)) invalid_cells++
      return medians[j]
    })
    if (!valid) return
    const { label, confidence } = predict(model, values)
    rows.push({ row_index, label, confidence })
    class_counts[label] = (class_counts[label] ?? 0) + 1
    if (label === 'BENIGN') return
    const features = Object.fromEntries(feature_columns.map((name, j) => [name, values[j]]))
    for (const name of ['Source IP', 'Destination IP', 'Source Port', 'Timestamp'])
      features[name] = row[headers.indexOf(name)] ?? null
    const level = (label === 'PortScan' ? 1 : 2) - Number(confidence < 0.6)
    pending.push({ id: alerts.length + pending.length + 1, category: label, confidence,
      severity: ['LOW', 'MEDIUM', 'HIGH'][level], row_index, upload_id: id, filename,
      features, created_at, source_ip: features['Source IP'], destination_ip: features['Destination IP'],
      destination_port: features['Destination Port'], flow_timestamp: features.Timestamp })
  })
  if (!rows.length) throw Error('No usable flow records found.')
  const csv = Papa.unparse([['row_index', 'label', 'confidence', 'is_malicious'],
    ...rows.map(r => [r.row_index, r.label, r.confidence.toFixed(4), r.label !== 'BENIGN'])])
  const download = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }))
  const upload = { id, filename, row_count: rows.length, malicious_count: pending.length,
    invalid_cells, class_counts, created_at, download }
  uploads.unshift(upload)
  results.set(id, rows)
  alerts.unshift(...pending.reverse())
  return upload
}

function stats() {
  const class_distribution = {}, severity_counts = {}
  for (const upload of uploads) {
    for (const [key, count] of Object.entries(upload.class_counts))
      class_distribution[key] = (class_distribution[key] ?? 0) + count
  }
  for (const a of alerts) severity_counts[a.severity] = (severity_counts[a.severity] ?? 0) + 1
  const benign_records = class_distribution.BENIGN ?? 0
  return { uploads: uploads.length, total_records: benign_records + alerts.length,
    malicious_records: alerts.length, benign_records, class_distribution, severity_counts,
    recent_alerts: alerts.slice(0, 10) }
}

export async function demoApi(path, options) {
  ready ??= initialize()
  const model = await ready
  const { pathname, searchParams } = new URL(path, location.origin)
  const q = Object.fromEntries(searchParams)
  const [, section, key, action] = pathname.replace('/api/v1', '').split('/')
  const page = rows => {
    const end = Number(q.page) * Number(q.page_size)
    return { total: rows.length, items: rows.slice(end - q.page_size, end) }
  }
  if (section === 'health') return { status: 'ok' }
  if (section === 'model') return model.info
  if (section === 'dashboard') return stats()
  if (section === 'upload') {
    const file = options.body.get('file')
    if (file.size > 2 * 1024 ** 2) throw Error('Choose a CSV up to 2 MB.')
    return analyze(model, await file.text(), file.name)
  }
  if (section === 'uploads') {
    if (!key) return uploads.slice(0, Number(q.limit))
    const upload = uploads.find(u => u.id === Number(key))
    if (!upload) throw Error('Upload unavailable in this session.')
    if (!action) return upload
    return page(results.get(upload.id).filter(r => (!q.label || q.label === r.label)
      && (!q.malicious_only || r.label !== 'BENIGN') && r.confidence >= Number(q.min_confidence ?? 0)
      && (!q.row_index || r.row_index === Number(q.row_index))))
  }
  if (section === 'alerts' && !key)
    return page(alerts.filter(a => ['upload_id', 'category', 'severity'].every(k => !q[k] || q[k] === String(a[k]))))
  const alert = alerts.find(a => a.id === Number(key))
  if (!alert) throw Error('Alert unavailable in this session.')
  return alert
}
