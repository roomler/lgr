import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const postinst = readFileSync(join(import.meta.dir, '..', '..', '..', 'server', 'packaging', 'linux', 'postinst'), 'utf8').replace(/^\s*#.*$/gm, '')

/** What is in the data directory is the service user's: the package's script, which runs as root, sets the directory and nothing in it. */
describe('the server package on Linux', () => {
  it('sets the owner and the rights of the data directory alone', () => {
    const set = postinst.split('\n').map(l => l.trim()).filter(l => /^(chown|chmod|chgrp|install -d)\b/.test(l))
    expect(set).toEqual(['chown "$USER:$USER" "$DATA"', 'chmod 0750 "$DATA"'])
  })

  it("makes the keys' directory where there is none, as the service's user", () => {
    expect(postinst.split('\n').filter(l => l.includes('$DATA/')).map(l => l.trim())).toEqual([
      'if [ ! -e "$DATA/keys" ] && [ ! -L "$DATA/keys" ]; then',
      'runuser -u "$USER" -- mkdir -m 0700 "$DATA/keys"',
    ])
  })
})
