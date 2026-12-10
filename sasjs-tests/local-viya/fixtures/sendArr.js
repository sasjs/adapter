// Investigative JS twin: converts actual FETCH rows to positional arrays.
const tables = webout('FETCH')
webout('OPEN')
for (const [name, rows] of Object.entries(tables))
  webout(
    'ARR',
    name,
    rows.map((row) => Object.values(row))
  )
webout('CLOSE')
