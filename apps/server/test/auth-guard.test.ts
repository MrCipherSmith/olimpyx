import assert from 'node:assert/strict';
import test from 'node:test';
import { AuthRateLimiter, visitorKey } from '../src/auth-guard.js';

test('limits registration attempts by source and resets after the window', () => {
  let time = 0;
  const limiter = new AuthRateLimiter({ registerPerHour: 2, clock: () => time });
  assert.equal(limiter.registration('192.0.2.1').allowed, true);
  assert.equal(limiter.registration('192.0.2.1').allowed, true);
  const blocked = limiter.registration('192.0.2.1');
  assert.equal(blocked.allowed, false);
  if (!blocked.allowed) assert.equal(blocked.retryAfterSeconds, 3600);
  assert.equal(limiter.registration('192.0.2.2').allowed, true);
  time = 3_600_001;
  assert.equal(limiter.registration('192.0.2.1').allowed, true);
});

test('limits normalized account attempts across different source addresses', () => {
  const limiter = new AuthRateLimiter({ loginPerFiveMinutes: 100, loginPerAccountFifteenMinutes: 2 });
  assert.equal(limiter.login('192.0.2.1', 'Owner@Example.test').allowed, true);
  assert.equal(limiter.login('192.0.2.2', ' owner@example.TEST ').allowed, true);
  assert.equal(limiter.login('192.0.2.3', 'owner@example.test').allowed, false);
  assert.equal(limiter.login('192.0.2.3', 'different@example.test').allowed, true);
});

test('counts an IPv6 visitor by /64 prefix and IPv4 by address', () => {
  assert.equal(visitorKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1:2::/64');
  assert.equal(visitorKey('2001:0DB8:1:2::1'), '2001:db8:1:2::/64');
  assert.equal(visitorKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(visitorKey('::1'), '0:0:0:0::/64');
  assert.equal(visitorKey('fe80::1%eth0'), 'fe80:0:0:0::/64');
  assert.equal(visitorKey('64:ff9b::192.0.2.1'), '64:ff9b:0:0::/64');
  assert.equal(visitorKey('1:2:3:4:5:6:192.0.2.1'), '1:2:3:4::/64');
  assert.equal(visitorKey('::ffff:192.0.2.1'), '192.0.2.1');
  assert.equal(visitorKey('192.0.2.1'), '192.0.2.1');
  const limiter = new AuthRateLimiter({ registerPerHour: 1 });
  assert.equal(limiter.registration('2001:db8:1:2::1').allowed, true);
  assert.equal(limiter.registration('2001:db8:1:2::2').allowed, false);
  assert.equal(limiter.registration('2001:db8:1:3::1').allowed, true);
});
