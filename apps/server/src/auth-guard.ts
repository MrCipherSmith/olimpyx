import crypto from 'node:crypto';
import { isIPv6 } from 'node:net';

type Bucket = { count: number; resetsAt: number };
export type RateLimitResult = { allowed: true } | { allowed: false; retryAfterSeconds: number };

class FixedWindow {
  private readonly buckets = new Map<string, Bucket>();
  constructor(private readonly limit: number, private readonly windowMs: number, private readonly clock: () => number) {}
  consume(key: string): RateLimitResult {
    const currentTime = this.clock();
    const current = this.buckets.get(key);
    const bucket = !current || current.resetsAt <= currentTime ? { count: 0, resetsAt: currentTime + this.windowMs } : current;
    bucket.count += 1;
    this.buckets.set(key, bucket);
    if (this.buckets.size > 10_000) for (const [storedKey, value] of this.buckets) if (value.resetsAt <= currentTime) this.buckets.delete(storedKey);
    return bucket.count <= this.limit ? { allowed: true } : { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetsAt - currentTime) / 1000)) };
  }
}

/** One IPv6 visitor usually controls a whole /64, so the limits count that prefix. IPv4, also in its IPv6-mapped form, counts as is. */
export function visitorKey(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  const address = ip.split('%')[0];
  if (!isIPv6(address)) return ip;
  const [head, tail] = address.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  // A dotted IPv4 tail stands for two groups; it always lies in the lower half, so only its length matters.
  const width = left.length + right.length + (address.includes('.') ? 1 : 0);
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - width)).fill('0'), ...right];
  return `${groups.slice(0, 4).map(group => parseInt(group, 16).toString(16)).join(':')}::/64`;
}

export class AuthRateLimiter {
  private readonly registerIp: FixedWindow;
  private readonly loginIp: FixedWindow;
  private readonly loginAccount: FixedWindow;
  constructor(options: { registerPerHour?: number; loginPerFiveMinutes?: number; loginPerAccountFifteenMinutes?: number; clock?: () => number } = {}) {
    const clock = options.clock ?? Date.now;
    this.registerIp = new FixedWindow(options.registerPerHour ?? 10, 60 * 60_000, clock);
    this.loginIp = new FixedWindow(options.loginPerFiveMinutes ?? 30, 5 * 60_000, clock);
    this.loginAccount = new FixedWindow(options.loginPerAccountFifteenMinutes ?? 10, 15 * 60_000, clock);
  }
  registration(ip: string): RateLimitResult { return this.registerIp.consume(visitorKey(ip)); }
  login(ip: string, email: string): RateLimitResult {
    const ipResult = this.loginIp.consume(visitorKey(ip));
    const normalized = email.trim().toLowerCase();
    const accountKey = crypto.createHash('sha256').update(normalized).digest('hex');
    const accountResult = this.loginAccount.consume(accountKey);
    if (!ipResult.allowed) return ipResult;
    return accountResult;
  }
}
