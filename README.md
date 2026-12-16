### socket-call

This small library on top of socket.io allows to call events like any regular async Typescript function.

[Code Sandbox demo here!](https://codesandbox.io/p/github/bperel/socket-call/main)

Usage example:

- Server side:

```typescript
import { Server } from "socket.io";
import {
  type NamespaceProxyTarget,
  type ServerSentStartEndEvents,
  useSocketEvents,
} from "socket-call-server";

const io = new Server();
user(io);
io.listen(3000);

type SessionData = {
  user?: {
    username: string;
  };
};

type UserServerSentEvents = {
  showServerMessage: (message: string) => void;
};

const listenEvents = (services: UserServices) => ({
  // Add your events here, the name of the event is the name of the function
  login: async (username: string) => {
    services._socket.data.user = { username };
    console.log(`User ${username} logged in`);
    setInterval(() => {
      // Calling an event that's handled client-side
      services.showServerMessage(`You're still logged in ${username}!`);
    }, 1000);
    return `You are now logged in ${username}!`;
  },
});

type UserServices = NamespaceProxyTarget<
  Socket<typeof listenEvents, UserServerSentEvents, object, SessionData>,
  UserServerSentEvents
>;

const { client, server } = useSocketEvents<
  typeof listenEvents,
  UserServerSentEvents
>("/user", {
  listenEvents,
});

export type ClientEmitEvents = (typeof client)["emitEvents"];
export type ClientListenEvents = (typeof client)["listenEvents"];
```

#### Runtime validation

Event arguments arrive from the network, so their declared types are a promise
rather than a guarantee. Wrap a handler in `ev` to check them at runtime with
[Valibot](https://valibot.dev):

```typescript
import * as v from "valibot";
import { ev } from "socket-call-server/valibot";

const listenEvents = (services: UserServices) => ({
  // `username` needs no annotation: its type is inferred from the schema
  login: ev(v.pipe(v.string(), v.minLength(3)))(async (username) => {
    services._socket.data.user = { username };
    return `You are now logged in ${username}!`;
  }),

  // events without arguments, and plain unvalidated events, work as before
  logout: ev()(async () => "Bye!"),
  double: async (n: number) => n * 2,
});
```

One schema per positional argument. The schemas are the single source of truth:
the handler's parameters are inferred from them, so nothing is written twice and
a handler whose parameters contradict its schemas is a compile error.

A trailing schema that accepts `undefined` — `v.optional(...)`, `v.nullish(...)`
— makes the argument omissible rather than merely nullable, so callers can leave
it out instead of passing an explicit `undefined`:

```typescript
createEntry: ev(
  v.number(),
  v.optional(v.number()),
)(async (position, parentId) => createEntry(position, parentId));
// (position: number, parentId?: number) => Promise<…>
// client: createEntry(3) and createEntry(3, 7) both typecheck
```

Only trailing arguments are omissible: an optional schema followed by a required
one is still a slot the caller has to fill. A default (`v.optional(v.number(),
0)`) leaves the argument optional for the caller while the handler receives a
number, with no narrowing check to write.

Only the input is validated — the return type is inferred from the handler body,
which keeps the client-facing types intact without an output schema.

When validation fails the handler is never called and the client's promise
rejects with a `SocketCallError` carrying `error: "VALIDATION_ERROR"` and an
`errorDetails` string listing the offending arguments. Any other error thrown by
a handler rejects with `error: "INTERNAL_ERROR"`, with the original error logged
server-side and kept out of the payload. Pass `onEventError` to
`useSocketEvents` to report these somewhere other than the console.

Give a validation action a message and the event returns it rather than
throwing, with the message in its return type:

```typescript
const TOO_SHORT = "Username must be at least 3 characters long";
const TOO_LONG = "Username must be at most 20 characters long";

login: ev(
  v.pipe(v.string(), v.minLength(3, TOO_SHORT), v.maxLength(20, TOO_LONG)),
)(async (username) => `You are now logged in ${username}!`);
// (username: string) => Promise<
//   | string
//   | { error: typeof TOO_SHORT | typeof TOO_LONG | "VALIDATION_ERROR";
//       errorDetails?: string }
// >
```

A rejection with no declared message answers `VALIDATION_ERROR` with the same
`errorDetails`, so the union above is the complete set of errors an event can
answer with, and the client's `SocketCallError` narrows `error` to it. Messages
form a flat union across arguments.

`valibot` is an optional peer dependency: it is only needed if you import
`socket-call-server/valibot`.

- Client side:

```typescript
import { SocketClient } from "socket-call-client";
import {
  type ClientListenEvents as UserListenEvents,
  type ClientEmitEvents as UserEmitEvents,
} from "../server/user.ts";

const socket = new SocketClient("http://localhost:3000");
const user = socket.addNamespace<UserEmitEvents, UserListenEvents>("/user");

// Calling an event that's declared server-side
user.login(username.value).then((message) => {
  console.log("Server acked with", message);
});

// Handling an event that is sent by the server
user.showServerMessage = (message) => {
  console.log("Server sent us the message", message);
};
```

Listeners can be assigned before or after the connection is made. Assigning
again replaces the previous listener, and assigning `undefined` removes it.

Names starting with `_` belong to socket-call (`_socket`, `_timeout`, …), and
`then` would make namespaces look like promises, so neither side may use one as
an event name: it is a compile error.

#### Connection

A namespace connects on its first call, or on `_connect()`; `_disconnect()`
closes it, and the next call or `_connect()` reconnects with the same
listeners. Calls still waiting for an answer without a `_timeout` never settle
once disconnected.

Options passed to socket.io's `io()` go in `socketOptions`, for every namespace
or for one, and are merged over socket-call's defaults (`timeout: 1000`,
`transports: ["websocket"]`, `multiplex: false`):

```typescript
const socket = new SocketClient("http://localhost:3000", {
  socketOptions: { path: "/api/socket.io", reconnectionDelayMax: 10_000 },
  logger: {
    debug: () => {},
    info: () => {},
    warn: console.warn,
    error: console.error,
  },
});
const user = socket.addNamespace<UserEmitEvents, UserListenEvents>("/user", {
  socketOptions: { transports: ["websocket", "polling"] },
  onConnectError: (error, namespace, eventName) => {},
  onConnected: (namespace) => {},
});
```

`logger` receives the client's output, which goes to `console` by default: pass
one with no-op methods to silence it. `onConnectError` and `onConnected` can
also be set on the client for all of its namespaces
(`socket.onConnectError = …`); a namespace's own replaces them. When a call that
could not be served from the cache is waiting while the connection fails,
`onConnectError` receives an `offline_no_cache` error and that call's event
name.

#### Fire-and-forget, timeouts and volatile

Every call waits for the server's answer, but nothing forces the caller to: to
fire and forget, call the event without `await`. Add a `.catch` if the event can
answer with an error, or it surfaces as an unhandled rejection:

```typescript
user.runProcess().catch(() => {});
```

A call whose answer is lost would never settle. `_timeout(ms)` makes it reject
with a `SocketCallError` whose `error` is `TIMEOUT` (exported as
`TIMEOUT_ERROR`), which joins the typed rejection:

```typescript
await user._timeout(5000).login(username, password);
```

`_volatile` emits without waiting for an answer, and lets socket.io drop the
event when the connection is not ready — for frequent, disposable updates:

```typescript
user._volatile.cursorMoved(x, y); // returns nothing
```

`_timeout` and `_cache` (see [Caching](#caching)) chain in any order:
`user._timeout(5000)._cache(false).getProfile(1)`.

#### Broadcasting and rooms

On the server, `services` emits to the socket that made the call. Its modifiers
mirror socket.io's, and chain:

```typescript
const listenEvents = (services: UserServices) => ({
  joinRoom: async (room: string) => {
    services._socket.join(room);
    services._to(room).showServerMessage("Someone joined"); // the room, except this socket
  },
  login: async (username: string) => {
    services._broadcast.showServerMessage(`${username} is here`); // everyone else
    services._namespace.showServerMessage("Hello all"); // everyone, this socket included
    services._to("admins")._except("muted")._volatile.showServerMessage("…");
    return `You are now logged in ${username}!`;
  },
});
```

`server(io)` returns the same emitter for the whole namespace, to emit from
outside of any handler, for instance from an HTTP route:

```typescript
const userNamespace = server(io);
userNamespace._to(`user:${id}`).showServerMessage("Your export is ready");
```

To run handlers outside of a socket event — an HTTP upload reusing the logic
of an event, say — `getSocketServices(socket)` builds the `services` a
connection would get, from a socket you looked up:

```typescript
const socket = io.of("/user").sockets.get(socketId)!;
await listenEvents(getSocketServices(socket)).importFile(file);
```

#### Server → client acks

A server-sent event that declares a return type waits for an answer: the client
listener's return value. Waiting requires `_timeout(ms)`, and a broadcast
resolves to one answer per client:

```typescript
// server
type UserServerSentEvents = {
  askConfirmation: (question: string) => boolean;
};

const listenEvents = (services: UserServices) => ({
  deleteAccount: async () => {
    const confirmed = await services._timeout(30_000).askConfirmation("Sure?");
    //    ^ boolean
    const votes = await services._namespace
      ._timeout(5000)
      .askConfirmation("Vote?");
    //    ^ boolean[]
  },
});
```

```typescript
// client
user.askConfirmation = async (question) => window.confirm(question);
```

The promise rejects when the timeout elapses, which is also what happens when a
client listener throws: its error is logged client-side and no answer is sent.

`serverSideEmit`, `fetchSockets`, `disconnectSockets` and the other socket.io
calls have no wrapper: use `services._socket` for them.

#### Caching

Event responses can be cached per namespace. A cache needs a `storage` and a
`ttl`, and then applies to every event of that namespace:

```typescript
import { SocketClient } from "socket-call-client";
import { createStorage } from "unstorage";
import localStorageDriver from "unstorage/drivers/localstorage";

const socket = new SocketClient("http://localhost:3000");
const user = socket.addNamespace<UserEmitEvents, UserListenEvents>("/user", {
  cache: {
    storage: createStorage({
      driver: localStorageDriver({ base: "socket-call" }),
    }),
    ttl: 5 * 60 * 1000,
    staleTtl: 24 * 60 * 60 * 1000,
  },
});
```

Entries are keyed by namespace, event name and arguments, so `user.getProfile(1)`
and `user.getProfile(2)` are cached separately.

`ttl` is how long a response is served from the cache instead of reaching the
server. `staleTtl` extends that window, but the extension only applies while the
connection is down or while `cacheHydrator` is priming the cache: an entry past
its `ttl` is always refetched when the server is reachable. It is what lets an
offline client keep working on data it already has. Leave `staleTtl` unset and
expired entries are simply dropped.

Both accept a function instead of a number when the duration depends on the
event:

```typescript
const ttl = (event: string) => (event === "getProfile" ? 60_000 : 5_000);
```

`_cache(…)` overrides these settings for a single call. `false` bypasses the
cache; an object takes the same keys as the namespace `cache` option, each of
them optional, and is merged over it:

```typescript
await user._cache(false).getProfile(1);
await user._cache({ ttl: 60_000 }).getProfile(1);
// a namespace configured without a cache can still cache one call
await user._cache({ storage, ttl: 60_000 }).getProfile(1);
```

To never cache some events of a namespace, pass `disableCache`:

```typescript
cache: { storage, ttl, disableCache: (event) => event === "getNotifications" },
```

A storage is anything implementing `SocketCacheStorage` (`getItem`, `setItem`
and `removeItem`); the client itself decides whether an entry is fresh, stale or
expired. Any [unstorage](https://unstorage.unjs.io) instance fits as-is, which
covers memory, `localStorage`, IndexedDB, Redis and more. Other libraries only
need a thin adapter:

```typescript
import type { SocketCacheStorage } from "socket-call-client";
import { get, set, del } from "idb-keyval";

const storage: SocketCacheStorage = {
  getItem: (key) => get(key),
  setItem: (key, entry) => set(key, entry),
  removeItem: (key) => del(key),
};
```

A failed cache write (a full `localStorage`, for instance) is logged and does
not fail the call.

#### Observing client state

`user._ongoingCalls` (the calls of a namespace that are waiting for an answer)
and `socket.cacheHydrator.state` are framework-agnostic stores: read the current
value with `.value`, or `subscribe` to be called with it now and on every
change. Values are replaced rather than mutated, so they plug into any UI
library:

```typescript
// Vue
const ongoingCalls = shallowRef(user._ongoingCalls.value);
onScopeDispose(
  user._ongoingCalls.subscribe((calls) => (ongoingCalls.value = calls)),
);

// React
const ongoingCalls = useSyncExternalStore(
  user._ongoingCalls.subscribe,
  () => user._ongoingCalls.value,
);

// Svelte: stores are used as-is
const ongoingCalls = user._ongoingCalls; // then `$ongoingCalls` in markup
```

#### Upgrading to 0.13

- The trailing `{ disableCache: true }` argument is gone: an event's last argument
  is now always sent as-is. Replace `user.getProfile(1, { disableCache: true })`
  with `user._cache(false).getProfile(1)`.
- `session.clearSession` and `session.sessionExists` are gone: they were never
  called. `session` only takes `getToken`.
- Cache entries left behind by axios-cache-interceptor (before 0.12) are no
  longer recognized: clear the cache storage when upgrading from an older
  version.
- `onConnectError` is now called once per connection error, rather than once
  more for every call made so far.
- `getServerSentEvents` is removed. To emit from outside of a handler, use the
  emitter returned by `server(io)`: `getServerSentEvents(io.of("/user").to(room))`
  becomes `server(io)._to(room)`. To call handlers with a socket's `_socket`,
  use `getSocketServices(socket)`, which builds the full `services` (rooms,
  broadcast, acks) rather than a plain emitter. The `EmitTarget` type is removed
  with it.
- `client.listenEventsInterfaces` is renamed to `client.listenEvents`; the old
  name still works but is deprecated.
- `middlewares` is optional.
- Client listeners of server-sent events are now optional properties, and
  server-sent events may declare a return type (see
  [Server → client acks](#server--client-acks)).
