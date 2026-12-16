import {
  SocketClient,
  SocketCallError,
  type Errorable,
  type EventError,
  type SuccessfulEventOutput,
} from "../index";

type AuthEvents = {
  changePassword: (p: {
    token: string;
    password: string;
  }) => Promise<
    Errorable<{ jwt: string }, "Invalid token" | "Password too short">
  >;
};

const auth = new SocketClient("wss://x").addNamespace<AuthEvents>("/auth");

// 1. resolved value has no error branch
auth.changePassword({ token: "t", password: "p" }).then((r) => {
  const jwt: string = r.jwt;
  return jwt;
});

// 2. .catch() keeps the literal union; exhaustive switch proven by `never`
auth.changePassword({ token: "t", password: "p" }).catch((e) => {
  switch (e.error) {
    case "Invalid token":
      return 1;
    case "Password too short":
      return 2;
  }
  const exhaustive: never = e.error;
  return exhaustive;
});

// 3. a typo in a case label is rejected
auth.changePassword({ token: "t", password: "p" }).catch((e) => {
  // @ts-expect-error "Nope" is not part of the error union
  if (e.error === "Nope") return 1;
  return 0;
});

// 4. ScopedError members are reachable by narrowing
auth.changePassword({ token: "t", password: "p" }).catch((e) => {
  if ("selector" in e) {
    const sel: string = e.selector;
    return sel;
  }
  return "";
});

// 5. it really is an Error instance
auth.changePassword({ token: "t", password: "p" }).catch((e) => {
  const isErr: boolean = e instanceof SocketCallError && e instanceof Error;
  return isErr;
});

// 5. Error-ness: message and stack exist for Sentry
auth.changePassword({ token: "t", password: "p" }).catch((e) => {
  const m: string = e.message;
  const s: string | undefined = e.stack;
  return [m, s];
});

// 6. destructuring the payload still works (backward compat)
auth.changePassword({ token: "t", password: "p" }).catch(({ error }) => error);

// 7. exported helpers still resolve
type Ok = SuccessfulEventOutput<AuthEvents, "changePassword">;
type Err = EventError<AuthEvents, "changePassword">;
const _ok: Ok = { jwt: "x" };
const _err: Err = { error: "Invalid token" };
void [_ok, _err];

// 7b. the rejection type survives a .then() placed before .catch()
auth
  .changePassword({ token: "t", password: "p" })
  .then((r) => r.jwt)
  .catch((e) => {
    // @ts-expect-error "Nope" is not part of the error union
    if (e.error === "Nope") return "";
    const known: "Invalid token" | "Password too short" = e.error;
    return known;
  });

// 8. await inside try/catch: binding is `unknown` (documented TS limitation)
async function viaTryCatch() {
  try {
    await auth.changePassword({ token: "t", password: "p" });
  } catch (e) {
    // @ts-expect-error catch clause variables cannot be typed
    const bad: { error: string } = e;
    return bad;
  }
}
void viaTryCatch;

// 9. modifiers: _timeout adds TIMEOUT to the rejection, in either chain order
auth
  ._timeout(1000)
  ._cache(false)
  .changePassword({ token: "t", password: "p" })
  .catch((e) => {
    const known: "Invalid token" | "Password too short" | "TIMEOUT" = e.error;
    return known;
  });
auth
  ._cache({ ttl: 1000 })
  ._timeout(1000)
  .changePassword({ token: "t", password: "p" })
  .catch((e) => {
    const known: "Invalid token" | "Password too short" | "TIMEOUT" = e.error;
    return known;
  });
auth.changePassword({ token: "t", password: "p" }).catch((e) => {
  // @ts-expect-error without _timeout there is no TIMEOUT
  if (e.error === "TIMEOUT") return 1;
  return 0;
});

// 10. _cache takes the namespace cache keys, each optional
auth._cache({
  ttl: (event, args) => (event === "changePassword" ? args.length : 0),
});
// @ts-expect-error `true` is not an override: only `false` or settings
auth._cache(true);

// 11. _volatile does not wait for anything
const fired: void = auth._volatile.changePassword({
  token: "t",
  password: "p",
});
void fired;

// 12. trailing optional arguments can be left out, and there is no options arg anymore
type EntryEvents = {
  createEntry: (position: number, parentId?: number) => Promise<number>;
};
const entries = new SocketClient("wss://x").addNamespace<EntryEvents>("/e");
entries.createEntry(3);
entries.createEntry(3, 7);
// @ts-expect-error the trailing { disableCache } argument is gone
entries.createEntry(3, 7, { disableCache: true });

// 13. listeners: parameters inferred, ack answers checked, removable
type ServerSent = {
  showReminder: (message: string) => void;
  askConfirmation: (question: string) => boolean;
};
const user = new SocketClient("wss://x").addNamespace<EntryEvents, ServerSent>(
  "/u",
);
user.showReminder = (message) => {
  const m: string = message;
  return m.length; // a void event ignores whatever the listener returns
};
user.askConfirmation = async (question) => question.length > 0;
// @ts-expect-error the server expects a boolean answer
user.askConfirmation = () => "yes";
user.showReminder = undefined;

// 14. `_`-prefixed names belong to the namespace, so events cannot use them
const client = new SocketClient("wss://x");
// @ts-expect-error `_timeout` is a modifier, not an event
client.addNamespace<{ _timeout: () => Promise<void> }>("/r");
// @ts-expect-error server-sent events cannot use a reserved name either
client.addNamespace<EntryEvents, { _socket: () => void }>("/r");
client.addNamespace<{ under_score: () => Promise<void> }>("/r");
// @ts-expect-error `then` would make the namespace a thenable
client.addNamespace<{ then: () => Promise<void> }>("/r");
// @ts-expect-error nor may a server-sent event be called `then`
client.addNamespace<EntryEvents, { then: () => void }>("/r");
