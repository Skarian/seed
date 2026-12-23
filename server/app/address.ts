import { SeedError } from '../../shared/client-failure.js';
import { networkInterfaces } from 'node:os';
import { isIP } from 'node:net';
export function validateAddress(host: string, port: number) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new SeedError('Port must be an integer from 1024 to 65535.');
  if (host === '127.0.0.1') return;
  const [first, second = 0] = host.split('.').map(Number);
  const privateAddress =
    first === 10 ||
    (first === 192 && second === 168) ||
    (first === 172 && second >= 16 && second <= 31);
  const assigned = Object.values(networkInterfaces())
    .flat()
    .some((address) => address?.address === host);
  if (isIP(host) !== 4 || !privateAddress || !assigned)
    throw new SeedError(
      'Use loopback or an assigned private IPv4 address. If your LAN address changed, rerun seed setup --host NEW_IP.',
    );
}
