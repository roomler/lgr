import { mongoose } from 'db/connection'

/**
 * For a test that fakes a stall by moving `performance.now` alone. The silence of the database is counted on that clock
 * (#1628, `db/connection.ts`), so the connection would read as gone until the driver's next heartbeat, up to 10 s. In a
 * process that really stood still that is so on either clock, and it is not what these tests are about. Returns the undo.
 */
export function databaseAlwaysHeard(): () => void {
  const was = Object.getOwnPropertyDescriptor(mongoose.connection, '_lastHeartbeatAt')!
  Object.defineProperty(mongoose.connection, '_lastHeartbeatAt', { get: () => null, set() {}, configurable: true })
  return () => { Object.defineProperty(mongoose.connection, '_lastHeartbeatAt', was) }
}
