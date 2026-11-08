import { io, type Socket } from "socket.io-client";

export type ScopedError<ErrorKey extends string = string> = {
  error: ErrorKey;
  message: string;
  selector: string;
};

export type Errorable<T, ErrorKey extends string> =
  | T
  | { error: ErrorKey; errorDetails?: string }
  | ScopedError<ErrorKey>;

export type WithoutError<T> = T extends { error: any; errorDetails?: any }
  ? never
  : T extends { error: any }
    ? never
    : T;

export type EventOutput<
  ClientEvents extends EventsMap,
  EventName extends keyof ClientEvents,
> = Awaited<ReturnType<ClientEvents[EventName]>>;

export type SuccessfulEventOutput<
  ClientEvents extends EventsMap,
  EventName extends keyof ClientEvents,
> = WithoutError<EventOutput<ClientEvents, EventName>>;

export type OnlyError<T> = T extends { error: any } ? T : never;

export class SocketCallError<
  Payload extends { error: string } = { error: string },
> extends Error {
  readonly payload: Payload;
  readonly namespace: string;
  readonly event: string;

  constructor(namespace: string, event: string, payload: Payload) {
    super(
      "message" in payload && typeof payload.message === "string"
        ? payload.message
        : `${namespace}/${event}: ${payload.error}`,
    );
    this.name = "SocketCallError";
    this.payload = payload;
    this.namespace = namespace;
    this.event = event;
    Object.assign(this, payload);
  }
}

export type ThrownEventError<T> = T extends unknown
  ? SocketCallError<OnlyError<T>> & OnlyError<T>
  : never;

/** The payload thrown (not resolved) when a handler returns an `error` key. */
export type EventError<
  ClientEvents extends EventsMap,
  EventName extends keyof ClientEvents,
> = OnlyError<EventOutput<ClientEvents, EventName>>;

/**
 * A promise whose rejection is typed. `then`, `catch` and `finally` all hand
 * back an `EventPromise` so that the rejection type survives chaining — a plain
 * `Promise` would widen the reason of any `catch` placed after a `then` to
 * `any`.
 */
export interface EventPromise<T, E> extends Promise<T> {
  then<TResult1 = T, TResult2 = never>(
    onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: E) => TResult2 | PromiseLike<TResult2>) | null,
  ): EventPromise<TResult1 | TResult2, E>;
  catch<R = never>(
    onrejected?: ((reason: E) => R | PromiseLike<R>) | null,
  ): EventPromise<T | R, E>;
  finally(onfinally?: (() => void) | null): EventPromise<T, E>;
}

type CacheDuration<Events extends EventsMap> =
  number | ((event: StringKeyOf<Events>, args: unknown[]) => number);

type MaybePromise<T> = T | Promise<T>;

/** A cached event response. Durations are in milliseconds. */
export type SocketCacheEntry = {
  data: unknown;
  createdAt: number;
  ttl: number;
  staleTtl?: number;
};

/**
 * Where cached responses live. Expiry is decided by the client, so a storage
 * only has to hand back what it was given. An unstorage instance
 * (https://unstorage.unjs.io) fits as-is.
 */
export interface SocketCacheStorage {
  getItem(key: string): MaybePromise<SocketCacheEntry | null | undefined>;
  setItem(key: string, entry: SocketCacheEntry): MaybePromise<void>;
  removeItem(key: string): MaybePromise<void>;
}

const getFreshness = (
  entry: SocketCacheEntry,
): "fresh" | "stale" | "expired" => {
  // Entries written through axios-cache-interceptor wrap the payload in an
  // HTTP response and carry a `state`: serving them would return the wrapper.
  if ("state" in entry) {
    return "expired";
  }
  const expiresAt = entry.createdAt + entry.ttl;
  const now = Date.now();
  if (now < expiresAt) {
    return "fresh";
  }
  if (entry.staleTtl !== undefined && now <= expiresAt + entry.staleTtl) {
    return "stale";
  }
  return "expired";
};

type SocketCacheOptions<Events extends EventsMap> = {
  storage: SocketCacheStorage;
  ttl: CacheDuration<Events>;
  /**
   * How long past `ttl` an entry may still be served, but only while offline
   * or while the cache hydrator is priming (`LOAD_CACHE`). Leave unset to drop
   * entries as soon as they expire.
   */
  staleTtl?: CacheDuration<Events>;
};

const resolveDuration = <Events extends EventsMap>(
  duration: CacheDuration<Events>,
  eventName: StringKeyOf<Events>,
  args: unknown[],
): number =>
  typeof duration === "function" ? duration(eventName, args) : duration;

type EventsMap = Record<string, (...args: any[]) => Promise<any>>;

/**
 * A value that can be observed without any UI framework. It follows the Svelte
 * store contract and plugs into React's `useSyncExternalStore`; values are
 * replaced, never mutated, so a changed value is always a new reference.
 */
export type ReadonlyStore<T> = {
  readonly value: T;
  /** Calls `listener` with the current value, then on every change. */
  subscribe: (listener: (value: T) => void) => () => void;
};

type Store<T> = ReadonlyStore<T> & { value: T };

const createStore = <T>(initialValue: T): Store<T> => {
  let value = initialValue;
  const listeners = new Set<(value: T) => void>();
  return {
    get value() {
      return value;
    },
    set value(newValue) {
      value = newValue;
      listeners.forEach((listener) => listener(value));
    },
    subscribe: (listener) => {
      listeners.add(listener);
      listener(value);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};

export type CacheHydratorState = {
  /** `DONE` once `loadRealDataFn` has settled, whichever calls it made. */
  mode: "LOAD_CACHE" | "HYDRATE" | "DONE";
  cachedCallsDone: string[];
  hydratedCallsDoneAmount: number;
};

type StringKeyOf<T> = keyof T & string;

type SpecialProperties = "_socket" | "_connect" | "_ongoingCalls";

type NamespaceProxyTargetInternal = {
  _socket: Socket | undefined;
  _connect: () => void;
  _ongoingCalls: ReadonlyStore<string[]>;
};

// The proxy throws any payload carrying an `error` key instead of resolving it,
// so the error branch moves out of the resolved type and into the rejection type.
type AddDisableCache<T> = T extends (
  ...args: infer Args
) => Promise<infer Return>
  ? (
      ...args: [...Args, { disableCache: boolean }] | Args
    ) => EventPromise<WithoutError<Return>, ThrownEventError<Return>>
  : never;

type NamespaceProxyTarget<
  Events extends EventsMap,
  ServerSentEvents extends Record<string, (...args: any[]) => void> = Record<
    string,
    never
  >,
> = {
  [K in keyof Events]: AddDisableCache<Events[K]>;
} & ServerSentEvents &
  NamespaceProxyTargetInternal;

type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

const formatValue = (obj: JsonValue): JsonValue => {
  if (typeof obj === "string") {
    return obj.length > 50 ? `${obj.slice(0, 50)}...` : obj;
  }
  if (Array.isArray(obj)) {
    return obj.map(formatValue);
  }
  if (
    obj &&
    typeof obj === "object" &&
    (typeof Buffer === "undefined" || !Buffer.isBuffer(obj))
  ) {
    return Object.entries(obj).reduce<{ [key: string]: JsonValue }>(
      (result, [key, value]) => ({
        ...result,
        [key]: formatValue(value),
      }),
      {},
    );
  }
  return obj;
};

export const stringifyEventParameters = (args: JsonValue[]): string => {
  let stringified = args
    .map((arg) => JSON.stringify(formatValue(arg)))
    .join(", ");
  if (stringified.length > 100) {
    stringified = stringified.substring(0, 100) + "...";
  }
  return stringified;
};

export class SocketClient {
  constructor(private socketRootUrl: string) {}

  private hydratorState = createStore<CacheHydratorState | undefined>(
    undefined,
  );

  private hydratorRunId = 0;

  public cacheHydrator = {
    state: this.hydratorState as ReadonlyStore<CacheHydratorState | undefined>,
    run: async (
      loadCachedDataFn: () => Promise<void>,
      loadRealDataFn: () => Promise<void> | void,
    ) => {
      const runId = ++this.hydratorRunId;
      this.hydratorState.value = {
        mode: "LOAD_CACHE",
        cachedCallsDone: [],
        hydratedCallsDoneAmount: 0,
      };

      console.debug("loading cache...");
      await loadCachedDataFn();

      this.hydratorState.value = {
        ...this.hydratorState.value,
        mode: "HYDRATE",
        hydratedCallsDoneAmount: 0,
      };

      console.debug("Hydrating...");
      try {
        await loadRealDataFn();
      } finally {
        // A newer run owns the state now; finishing this one must not end it.
        if (runId === this.hydratorRunId) {
          this.hydratorState.value = {
            ...this.hydratorState.value,
            mode: "DONE",
          };
        }
      }
    },
  };

  private countHydratedCall(eventConsoleString: string) {
    const state = this.hydratorState.value;
    if (
      state?.mode === "HYDRATE" &&
      state.cachedCallsDone.includes(eventConsoleString)
    ) {
      this.hydratorState.value = {
        ...state,
        hydratedCallsDoneAmount: state.hydratedCallsDoneAmount + 1,
      };
    }
  }

  public onConnectError = (
    e: Error,
    namespace: string,
    _eventName?: string,
  ) => {
    console.error(`${namespace}: connect_error: ${e}`);
  };
  public onConnected = (namespace: string) => {
    console.info(`${namespace}: connected`);
  };

  public addNamespace<
    Events extends EventsMap,
    ServerSentEvents extends Record<string, (...args: any[]) => void> = Record<
      string,
      never
    >,
  >(
    namespaceName: string,
    namespaceOptions: {
      onConnectError?: (e: Error, namespace: string) => void;
      onConnected?: (namespace: string) => void;

      session?: {
        getToken: () => Promise<string | null | undefined>;
        clearSession: () => Promise<void> | void;
        sessionExists: () => Promise<boolean>;
      };
      cache?: SocketCacheOptions<Events> & {
        disableCache?: (eventName: StringKeyOf<Events>) => boolean;
      };
    } = {},
  ): NamespaceProxyTarget<Events, ServerSentEvents> {
    const { session, cache } = namespaceOptions;
    let socket: Socket | undefined;

    let isOffline: boolean | undefined;

    const ongoingCalls = createStore<string[]>([]);

    const connect = () => {
      console.log("connect");
      console.log(
        `connecting to ${namespaceName} at ${new Date().toISOString()}`,
      );
      socket = io(this.socketRootUrl + namespaceName, {
        extraHeaders: {
          "X-Namespace": namespaceName,
        },
        timeout: 1000,
        transports: ["websocket"],
        multiplex: false,
        auth: async (cb) => {
          const token = await session?.getToken();
          cb(token ? { token } : {});
        },
      })
        .onAny((event, ...args) => {
          if (!["connect", "connect_error"].includes(event)) {
            console.debug(`${namespaceName}/${event} received`, args);
          }
        })
        .on("connect_error", (e) => {
          isOffline = true;
          console.log("connect_error", namespaceName, e);
          this.onConnectError(e, namespaceName);
        })
        .on("connect", () => {
          isOffline = false;
          console.log(
            `connected to ${namespaceName} at ${new Date().toISOString()}`,
          );

          this.onConnected(namespaceName);
        });
    };

    type ProxyTarget = NamespaceProxyTarget<Events, ServerSentEvents>;

    return new Proxy({} as ProxyTarget, {
      set: <EventName extends StringKeyOf<ServerSentEvents>>(
        _: never,
        event: EventName,
        callback: ServerSentEvents[EventName],
      ) => {
        socket?.on(event, callback as any);
        return true;
      },
      get: <
        EventNameOrSpecialProperty extends
          | SpecialProperties
          | StringKeyOf<Events>,
      >(
        _: never,
        eventName: EventNameOrSpecialProperty,
      ) => {
        switch (eventName) {
          case "_socket":
            return socket as ProxyTarget["_socket"];
          case "_connect":
            return connect as ProxyTarget["_connect"];
          case "_ongoingCalls":
            return ongoingCalls as ProxyTarget["_ongoingCalls"];
          case "__proto__":
          case "toJSON":
            return null as any;
        }

        type EventParameters = Parameters<Events[EventNameOrSpecialProperty]>;

        return async (
          ...args:
            | [...EventParameters, { disableCache: true }]
            | EventParameters
        ) => {
          if (!socket) {
            connect();
          }
          const startTime = Date.now();

          const lastArg = [...args].pop();
          const disableCache =
            lastArg &&
            typeof lastArg === "object" &&
            "disableCache" in lastArg &&
            lastArg.disableCache;
          if (disableCache) {
            args.pop();
          }

          const shortEventConsoleString =
            `${eventName}(${stringifyEventParameters(args)})` as const;
          const eventConsoleString = `${namespaceName}/${shortEventConsoleString}`;
          const debugCall = async (post: boolean = false, cached = false) => {
            const token = await session?.getToken();
            if (eventName !== "toJSON") {
              if (cached) {
                console.debug(`${eventConsoleString} served from cache`);
              } else {
                console.debug(
                  `${eventConsoleString} ${
                    post
                      ? `responded in ${Date.now() - startTime}ms`
                      : `called ${token ? "with token" : "without token"}`
                  } at ${new Date().toISOString()}`,
                );

                if (post) {
                  ongoingCalls.value = ongoingCalls.value.filter(
                    (call) => call !== shortEventConsoleString,
                  );
                } else {
                  ongoingCalls.value = ongoingCalls.value.concat(
                    shortEventConsoleString,
                  );
                }
              }
            }
          };
          let cacheKey;
          if (cache && !disableCache) {
            cacheKey = `${namespaceName}/${eventName} ${JSON.stringify(args)}`;
            const cacheEntry = await cache.storage.getItem(cacheKey);
            const freshness = cacheEntry && getFreshness(cacheEntry);
            if (freshness === "expired") {
              await cache.storage.removeItem(cacheKey);
            }
            // Past `ttl` the entry survives as "stale" for `staleTtl`, which is
            // only good enough when we cannot reach the server anyway.
            const mayUseStale =
              isOffline || this.hydratorState.value?.mode === "LOAD_CACHE";
            if (
              cacheEntry &&
              (freshness === "fresh" || (mayUseStale && freshness === "stale"))
            ) {
              debugCall(true, true);
              const hydratorState = this.hydratorState.value;
              if (hydratorState?.mode === "LOAD_CACHE") {
                this.hydratorState.value = {
                  ...hydratorState,
                  cachedCallsDone: [
                    ...hydratorState.cachedCallsDone,
                    eventConsoleString,
                  ],
                };
              } else {
                this.countHydratedCall(eventConsoleString);
              }
              return cacheEntry.data as any;
            }
          }

          socket!.on("connect_error", (e) => {
            isOffline = true;

            this.onConnectError(
              e.message === "websocket error"
                ? {
                    message: "offline_no_cache",
                    name: "offline_no_cache",
                  }
                : e,
              namespaceName,
              eventName,
            );
          });

          await debugCall();
          const data = await socket!.emitWithAck(eventName, ...args);

          if (data && typeof data === "object" && "error" in data) {
            throw new SocketCallError(namespaceName, eventName, data);
          }
          await debugCall(true);
          if (cache && cacheKey) {
            try {
              await cache.storage.setItem(cacheKey, {
                data,
                createdAt: Date.now(),
                ttl: resolveDuration(cache.ttl, eventName, args),
                staleTtl:
                  cache.staleTtl === undefined
                    ? undefined
                    : resolveDuration(cache.staleTtl, eventName, args),
              });
            } catch (e) {
              // e.g. a full localStorage: the call itself already succeeded.
              console.warn(`${eventConsoleString} could not be cached`, e);
            }
          }
          this.countHydratedCall(eventConsoleString);
          return data;
        };
      },
    });
  }
}
