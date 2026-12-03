// Tiny reporter: every drill records plain-English PASS / FAIL lines.
export function createReport() {
  const rows = []
  let section = ''
  return {
    section(name) {
      section = name
      console.log(`\n== ${name} ==`)
    },
    ok(label, cond, extra = '') {
      const pass = !!cond
      rows.push({ section, label, pass })
      console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}${extra ? '  — ' + extra : ''}`)
      return pass
    },
    note(text) {
      console.log(`      ${text}`)
    },
    get failed() {
      return rows.filter((r) => !r.pass)
    },
    get total() {
      return rows.length
    },
  }
}
