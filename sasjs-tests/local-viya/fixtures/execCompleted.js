// Synthetic trusted twin for the adapter's sasjs-tests Compute success case.
// No SAS runs here: this file is the only thing executed, and it is confined to
// the disposable drive the harness creates.
console.log(
  '1    data;\n2    do x=1 to 100;\n3    output;\n4    end;\n5    run;'
)
_webout = JSON.stringify({})
