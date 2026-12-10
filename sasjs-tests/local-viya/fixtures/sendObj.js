// Disposable JS twin, not SAS: FETCH has no schema, so only the known
// sometable fixture has explicit metadata and SAS missing=STRING rendering.
const tables = webout('FETCH')
webout('OPEN')
for (const [name, rows] of Object.entries(tables)) {
  const known = name.toLowerCase() === 'sometable'
  const output = rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([key, value]) => {
        if (
          known &&
          key.toLowerCase() === 'specialnumeric' &&
          typeof value === 'string' &&
          /^\.[a-z_]$/i.test(value)
        )
          value = value.slice(1).toUpperCase()
        return [key.toUpperCase(), value]
      })
    )
  )
  const options = known
    ? {
        showmeta: {
          vars: {
            VAR1: { format: '$char12.', label: '', length: 12, type: 'char' },
            VAR2: { format: 'best.', label: '', length: 8, type: 'num' },
            SPECIALNUMERIC: {
              format: 'best.',
              label: '',
              length: 8,
              type: 'num'
            }
          }
        }
      }
    : undefined
  webout('OBJ', name, output, options)
}
webout('CLOSE')
