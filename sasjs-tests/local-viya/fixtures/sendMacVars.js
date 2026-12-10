// Investigative JS twin: expose the upload count and first filename only.
webout('OPEN')
webout('OBJ', 'macvars', [
  { NAME: '_WEBIN_FILE_COUNT', VALUE: String(_WEBIN_FILE_COUNT) },
  { NAME: '_WEBIN_FILENAME', VALUE: _WEBIN_FILE_COUNT ? _WEBIN_FILENAME1 : '' }
])
webout('CLOSE')
