import {
  io,
  type ManagerOptions,
  type Socket,
  type SocketOptions,
} from "socket.io-client";

export type ScopedError<ErrorKey extends string = string> = {
  error: ErrorKey;
  message: string;
  selector: string;
};

export type Errorable<T, ErrorKey extends string> =
  T | { error: ErrorKey; errorDetails?: string } | ScopedError<ErrorKey>;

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

/** `_`-prefixed names are the namespace's own properties, and `then` would make it a thenable, so no event may use one. */
type WithoutReservedNames = { [K in `_${string}`]?: never } & {
  then?: never;
};

export type Logger = Pick<Console, "debug" | "info" | "warn" | "error">;

export type SocketClientOptions = {
  /** Passed to socket.io's `io()` for every namespace, over socket-call's defaults. */
  socketOptions?: Partial<ManagerOptions & SocketOptions>;
  /** Defaults to `console`. */
  logger?: Logger;
};

/** `error` of the rejection of a call made through `_timeout(ms)` that got no answer in time. */
export const TIMEOUT_ERROR = "TIMEOUT";

export type TimeoutError = ThrownEventError<{ error: typeof TIMEOUT_ERROR }>;

/** Per-call cache settings: `false` bypasses the cache, an object is merged over the namespace's. */
export type CacheOverride<Events extends EventsMap> =
  false | Partial<SocketCacheOptions<Events>>;

type ServerSentEventsMap = Record<string, (...args: any[]) => any>;

type NamespaceProxyTargetInternal<Events extends EventsMap> = {
  _socket: Socket | undefined;
  _connect: () => void;
  /** Calls still waiting without a `_timeout` never settle once disconnected. */
  _disconnect: () => void;
  _ongoingCalls: ReadonlyStore<string[]>;
  /** Emits without an ack, and socket.io may drop the event: nothing to wait for. */
  _volatile: {
    [K in keyof Events]: (...args: Parameters<Events[K]>) => void;
  };
};

// The proxy throws any payload carrying an `error` key instead of resolving it,
// so the error branch moves out of the resolved type and into the rejection type.
type EventCall<T, ExtraError> = T extends (
  ...args: infer Args
) => Promise<infer Return>
  ? (
      ...args: Args
    ) => EventPromise<
      WithoutError<Return>,
      ThrownEventError<Return> | ExtraError
    >
  : never;

type AckCalls<Events extends EventsMap, ExtraError = never> = {
  [K in keyof Events]: EventCall<Events[K], ExtraError>;
} & {
  _timeout: (ms: number) => AckCalls<Events, ExtraError | TimeoutError>;
  _cache: (options: CacheOverride<Events>) => AckCalls<Events, ExtraError>;
};

// Listeners whose event declares a return value answer the server's ack with it.
type ServerSentListeners<ServerSentEvents extends ServerSentEventsMap> = {
  [K in keyof ServerSentEvents]?: (
    ...args: Parameters<ServerSentEvents[K]>
  ) => [ReturnType<ServerSentEvents[K]>] extends [void]
    ? void
    : MaybePromise<Awaited<ReturnType<ServerSentEvents[K]>>>;
};

type NamespaceProxyTarget<
  Events extends EventsMap,
  ServerSentEvents extends ServerSentEventsMap = Record<string, never>,
> = AckCalls<Events> &
  ServerSentListeners<ServerSentEvents> &
  NamespaceProxyTargetInternal<Events>;

type CallFlags<Events extends EventsMap> = {
  timeout?: number;
  cache?: CacheOverride<Events>;
};

/** Keeps the proxies from being mistaken for thenables or iterables. */
const isEventName = (prop: string | symbol): prop is string =>
  typeof prop === "string" && prop !== "then";

type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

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
  constructor(
    private socketRootUrl: string,
    private options: SocketClientOptions = {},
  ) {}

  // Field initializers may run before parameter properties are assigned, so `options` is read lazily.
  private get logger(): Logger {
    return this.options.logger ?? console;
  }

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

      this.logger.debug("loading cache...");
      await loadCachedDataFn();

      this.hydratorState.value = {
        ...this.hydratorState.value,
        mode: "HYDRATE",
        hydratedCallsDoneAmount: 0,
      };

      this.logger.debug("Hydrating...");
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
    this.logger.error(`${namespace}: connect_error: ${e}`);
  };
  public onConnected = (namespace: string) => {
    this.logger.info(`${namespace}: connected`);
  };

  public addNamespace<
    Events extends EventsMap & WithoutReservedNames,
    ServerSentEvents extends ServerSentEventsMap & WithoutReservedNames =
      Record<string, never>,
  >(
    namespaceName: string,
    namespaceOptions: {
      onConnectError?: (
        e: Error,
        namespace: string,
        eventName?: string,
      ) => void;
      onConnected?: (namespace: string) => void;

      session?: {
        getToken: () => Promise<string | null | undefined>;
      };
      cache?: SocketCacheOptions<Events> & {
        disableCache?: (eventName: StringKeyOf<Events>) => boolean;
      };
      /** Merged over the client's `socketOptions`. */
      socketOptions?: Partial<ManagerOptions & SocketOptions>;
    } = {},
  ): NamespaceProxyTarget<Events, ServerSentEvents> {
    const { session, cache } = namespaceOptions;
    const logger = this.logger;
    let socket: Socket | undefined;

    let isOffline: boolean | undefined;

    const ongoingCalls = createStore<string[]>([]);

    // One object per call past the cache, so `onConnectError` can name the latest one still waiting.
    const networkCalls: { eventName: string }[] = [];

    // Kept here so that listeners assigned before the socket exists are not lost.
    const listeners = new Map<string, (...args: unknown[]) => Promise<void>>();

    const connect = (): Socket => {
      if (socket?.active) {
        return socket;
      }
      socket?.disconnect();
      logger.info(
        `connecting to ${namespaceName} at ${new Date().toISOString()}`,
      );
      const socketOptions = {
        ...this.options.socketOptions,
        ...namespaceOptions.socketOptions,
      };
      socket = io(this.socketRootUrl + namespaceName, {
        timeout: 1000,
        transports: ["websocket"],
        multiplex: false,
        auth: async (cb) => {
          const token = await session?.getToken();
          cb(token ? { token } : {});
        },
        ...socketOptions,
        extraHeaders: {
          "X-Namespace": namespaceName,
          ...socketOptions.extraHeaders,
        },
      })
        .onAny((event, ...args) => {
          if (!["connect", "connect_error"].includes(event)) {
            logger.debug(`${namespaceName}/${event} received`, args);
          }
        })
        .on("connect_error", (e) => {
          isOffline = true;
          const eventName = networkCalls.at(-1)?.eventName;
          (namespaceOptions.onConnectError ?? this.onConnectError)(
            eventName && e.message === "websocket error"
              ? { message: "offline_no_cache", name: "offline_no_cache" }
              : e,
            namespaceName,
            eventName,
          );
        })
        .on("connect", () => {
          isOffline = false;
          (namespaceOptions.onConnected ?? this.onConnected)(namespaceName);
        });
      for (const [event, listener] of listeners) {
        socket.on(event, listener);
      }
      // The namespace already connects lazily, on its first call or `_connect()`.
      if (socketOptions.autoConnect === false) {
        socket.connect();
      }
      return socket;
    };

    const disconnect = () => {
      socket?.disconnect();
      socket = undefined;
      isOffline = undefined;
    };

    const wrapListener =
      (event: string, listener: (...args: unknown[]) => unknown) =>
      async (...args: unknown[]) => {
        // socket.io appends the ack callback when the server waits for an answer.
        const ack =
          typeof args.at(-1) === "function"
            ? (args.pop() as (answer: unknown) => void)
            : undefined;
        try {
          const answer = await listener(...args);
          ack?.(answer);
        } catch (e) {
          // Not acked: the server is waiting with a timeout and rejects on its own.
          logger.error(`${namespaceName}/${event} listener threw`, e);
        }
      };

    const call = async (
      eventName: StringKeyOf<Events>,
      args: unknown[],
      flags: CallFlags<Events>,
    ) => {
      // `_disconnect()` may run while the call awaits the cache or the token.
      const callSocket = socket ?? connect();
      const startTime = Date.now();

      const shortEventConsoleString =
        `${eventName}(${stringifyEventParameters(args as JsonValue[])})` as const;
      const eventConsoleString = `${namespaceName}/${shortEventConsoleString}`;
      const debugCall = async (post: boolean = false, cached = false) => {
        if (cached) {
          logger.debug(`${eventConsoleString} served from cache`);
          return;
        }
        const token = post ? undefined : await session?.getToken();
        logger.debug(
          `${eventConsoleString} ${
            post
              ? `responded in ${Date.now() - startTime}ms`
              : `called ${token ? "with token" : "without token"}`
          } at ${new Date().toISOString()}`,
        );
      };

      const mergedCache =
        flags.cache === false || cache?.disableCache?.(eventName)
          ? undefined
          : { ...cache, ...flags.cache };
      const activeCache =
        mergedCache?.storage && mergedCache.ttl !== undefined
          ? (mergedCache as SocketCacheOptions<Events>)
          : undefined;

      let cacheKey;
      if (activeCache) {
        cacheKey = `${namespaceName}/${eventName} ${JSON.stringify(args)}`;
        const cacheEntry = await activeCache.storage.getItem(cacheKey);
        const freshness = cacheEntry && getFreshness(cacheEntry);
        if (freshness === "expired") {
          await activeCache.storage.removeItem(cacheKey);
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

      ongoingCalls.value = ongoingCalls.value.concat(shortEventConsoleString);
      const networkCall = { eventName };
      networkCalls.push(networkCall);
      try {
        await debugCall();
        let data;
        try {
          // `timeout()` flags the socket itself: it must be followed by the
          // emit in the same tick, before another call can consume the flag.
          data = await (flags.timeout === undefined
            ? callSocket.emitWithAck(eventName, ...args)
            : callSocket
                .timeout(flags.timeout)
                .emitWithAck(eventName, ...args));
        } catch (e) {
          // A disconnection rejects timed calls too, with another message.
          if (
            flags.timeout !== undefined &&
            (e as Error)?.message === "operation has timed out"
          ) {
            throw new SocketCallError(namespaceName, eventName, {
              error: TIMEOUT_ERROR,
            });
          }
          throw e;
        }

        if (data && typeof data === "object" && "error" in data) {
          throw new SocketCallError(namespaceName, eventName, data);
        }
        await debugCall(true);
        if (activeCache && cacheKey) {
          try {
            await activeCache.storage.setItem(cacheKey, {
              data,
              createdAt: Date.now(),
              ttl: resolveDuration(activeCache.ttl, eventName, args),
              staleTtl:
                activeCache.staleTtl === undefined
                  ? undefined
                  : resolveDuration(activeCache.staleTtl, eventName, args),
            });
          } catch (e) {
            // e.g. a full localStorage: the call itself already succeeded.
            logger.warn(`${eventConsoleString} could not be cached`, e);
          }
        }
        this.countHydratedCall(eventConsoleString);
        return data;
      } finally {
        // Identical calls share a string: remove only this one's.
        const ongoingIndex = ongoingCalls.value.indexOf(
          shortEventConsoleString,
        );
        ongoingCalls.value = ongoingCalls.value.filter(
          (_, index) => index !== ongoingIndex,
        );
        networkCalls.splice(networkCalls.indexOf(networkCall), 1);
      }
    };

    const ackProperty = (flags: CallFlags<Events>, eventName: string) => {
      switch (eventName) {
        case "_timeout":
          return (ms: number) => ackCalls({ ...flags, timeout: ms });
        case "_cache":
          return (options: CacheOverride<Events>) =>
            ackCalls({ ...flags, cache: options });
      }
      return (...args: unknown[]) =>
        call(eventName as StringKeyOf<Events>, args, flags);
    };

    const ackCalls = (flags: CallFlags<Events>): AckCalls<Events, unknown> =>
      new Proxy({} as AckCalls<Events, unknown>, {
        get: (_, prop) =>
          isEventName(prop) ? ackProperty(flags, prop) : undefined,
      });

    const volatileCalls = new Proxy(
      {} as NamespaceProxyTargetInternal<Events>["_volatile"],
      {
        get: (_, eventName) =>
          isEventName(eventName)
            ? (...args: unknown[]) => {
                (socket ?? connect()).volatile.emit(eventName, ...args);
              }
            : undefined,
      },
    );

    type ProxyTarget = NamespaceProxyTarget<Events, ServerSentEvents>;

    return new Proxy({} as ProxyTarget, {
      set: (_, event, listener) => {
        if (typeof event !== "string") {
          return false;
        }
        const previous = listeners.get(event);
        if (previous) {
          socket?.off(event, previous);
          listeners.delete(event);
        }
        if (typeof listener === "function") {
          const wrapped = wrapListener(event, listener);
          listeners.set(event, wrapped);
          socket?.on(event, wrapped);
        }
        return true;
      },
      get: (_, eventName) => {
        if (!isEventName(eventName)) {
          return undefined;
        }
        switch (eventName) {
          case "_socket":
            return socket;
          case "_connect":
            return connect;
          case "_disconnect":
            return disconnect;
          case "_ongoingCalls":
            return ongoingCalls;
          case "_volatile":
            return volatileCalls;
          case "__proto__":
          case "toJSON":
            return null;
        }
        return ackProperty({}, eventName);
      },
    });
  }
}
