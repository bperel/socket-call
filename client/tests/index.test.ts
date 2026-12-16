import { createStorage } from "unstorage";
import {
  SocketCallError,
  SocketClient,
  stringifyEventParameters,
  TIMEOUT_ERROR,
  type Errorable,
  type ScopedError,
  type SocketCacheEntry,
  type SocketCacheStorage,
} from "../index";
import { expect, describe, mock, beforeEach, it, jest } from "bun:test";

type ClientEvents = {
  testEvent: (arg1: string) => Promise<{ data: string }>;
  objectEvent: (filters: {
    disableCache: boolean;
  }) => Promise<{ data: string }>;
  failingEvent: (
    arg1: string,
  ) => Promise<Errorable<{ data: string }, "test error" | "invalid_username">>;
};

const mockSocket = {
  io: jest.fn(() => ({
    connect: jest.fn().mockReturnThis(),
    on: jest.fn().mockReturnThis(),
    off: jest.fn().mockReturnThis(),
    onAny: jest.fn().mockReturnThis(),
    emit: jest.fn(),
    emitWithAck: jest.fn().mockResolvedValue({ data: "test" }),
    timeout: jest.fn().mockReturnThis(),
    volatile: { emit: jest.fn() },
    disconnect: jest.fn(),
  })),
};

const removeTimestamps = ([log]: unknown[]) =>
  String(log).replace(/ (?:in [^ ]+ )?at [^Z]+Z/, "");

const buildStubStorage = (
  cachedValue: Record<string, SocketCacheEntry>,
): SocketCacheStorage => ({
  setItem: (key, data) => {
    console.log("setting cache", key, data);
    cachedValue[key] = data;
  },
  getItem: async (key) => {
    console.log("getting cache", key);
    return cachedValue[key];
  },
  removeItem: jest.fn(),
});

/** An entry that stays fresh for the whole test. */
const freshEntry = (data: unknown): SocketCacheEntry => ({
  data,
  createdAt: Date.now(),
  ttl: 60_000,
});

/** A socket whose calls each wait for `answer(i)`, i being the call's position. */
const mockDeferredSocket = () => {
  const answers: ((data: unknown) => void)[] = [];
  mock.module("socket.io-client", () => ({
    io: jest.fn(() => {
      const socket = {
        on: jest.fn(() => socket),
        onAny: jest.fn(() => socket),
        emitWithAck: jest.fn(
          () => new Promise((resolve) => answers.push(resolve)),
        ),
      };
      return socket;
    }),
  }));
  return {
    answer: (i: number) => answers[i]({ data: "test" }),
    tick: () => new Promise((resolve) => setTimeout(resolve, 0)),
  };
};

describe("SocketClient", () => {
  let socketClient: SocketClient;

  beforeEach(() => {
    mock.module("socket.io-client", () => mockSocket);
    socketClient = new SocketClient("http://test.com/");
  });

  describe("constructor", () => {
    it("should create instance with socket root url", () => {
      expect(socketClient).toBeInstanceOf(SocketClient);
    });
  });

  describe("cacheHydrator", () => {
    it("should handle cache hydration process", async () => {
      const loadCache = jest.fn().mockResolvedValue(undefined);
      const loadReal = jest.fn();

      await socketClient.cacheHydrator.run(loadCache, loadReal);

      expect(loadCache).toHaveBeenCalled();
      expect(loadReal).toHaveBeenCalled();
      expect(socketClient.cacheHydrator.state.value?.mode).toBe("DONE");
    });

    it("should stay in HYDRATE until loadRealDataFn settles", async () => {
      let finishRealData!: () => void;
      const running = socketClient.cacheHydrator.run(
        async () => {},
        () => new Promise<void>((resolve) => (finishRealData = resolve)),
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(socketClient.cacheHydrator.state.value?.mode).toBe("HYDRATE");

      finishRealData();
      await running;
      expect(socketClient.cacheHydrator.state.value?.mode).toBe("DONE");
    });

    it("should finish and rethrow when loadRealDataFn rejects", async () => {
      await expect(
        socketClient.cacheHydrator.run(
          async () => {},
          async () => {
            throw new Error("refresh failed");
          },
        ),
      ).rejects.toThrow("refresh failed");
      expect(socketClient.cacheHydrator.state.value?.mode).toBe("DONE");
    });

    it("should not let an older run end a newer one", async () => {
      let finishFirstRun!: () => void;
      const firstRun = socketClient.cacheHydrator.run(
        async () => {},
        () => new Promise<void>((resolve) => (finishFirstRun = resolve)),
      );
      await Promise.resolve();
      await Promise.resolve();

      let finishSecondCache!: () => void;
      const secondRun = socketClient.cacheHydrator.run(
        () => new Promise<void>((resolve) => (finishSecondCache = resolve)),
        () => {},
      );
      finishFirstRun();
      await firstRun;
      expect(socketClient.cacheHydrator.state.value?.mode).toBe("LOAD_CACHE");

      finishSecondCache();
      await secondRun;
      expect(socketClient.cacheHydrator.state.value?.mode).toBe("DONE");
    });

    it("should notify subscribers of every state change", async () => {
      const modes: (string | undefined)[] = [];
      const unsubscribe = socketClient.cacheHydrator.state.subscribe((state) =>
        modes.push(state?.mode),
      );

      await socketClient.cacheHydrator.run(
        async () => {},
        () => {},
      );
      unsubscribe();
      await socketClient.cacheHydrator.run(
        async () => {},
        () => {},
      );

      expect(modes).toEqual([undefined, "LOAD_CACHE", "HYDRATE", "DONE"]);
    });
  });

  describe("_ongoingCalls", () => {
    it("should list a call while it is pending", async () => {
      const namespace =
        socketClient.addNamespace<ClientEvents>("test-namespace");
      const snapshots: string[][] = [];
      namespace._ongoingCalls.subscribe((calls) => snapshots.push(calls));

      await namespace.testEvent("arg1");

      expect(snapshots).toEqual([[], ['testEvent("arg1")'], []]);
    });

    it("should keep an identical call listed until it is answered too", async () => {
      const { answer, tick } = mockDeferredSocket();
      const namespace = new SocketClient(
        "http://test.com/",
      ).addNamespace<ClientEvents>("test-namespace");

      const first = namespace.testEvent("arg1");
      const second = namespace.testEvent("arg1");
      await tick();
      answer(0);
      await first;

      expect(namespace._ongoingCalls.value).toEqual(['testEvent("arg1")']);

      answer(1);
      await second;

      expect(namespace._ongoingCalls.value).toEqual([]);
    });
  });

  describe("addNamespace", () => {
    it("should create namespace with basic configuration", () => {
      const namespace =
        socketClient.addNamespace<ClientEvents>("test-namespace");

      expect(namespace).toBeDefined();
      expect(namespace._socket).toBeUndefined();
      expect(typeof namespace._connect).toBe("function");
    });

    it("should handle connection with session token", () => {
      const mockToken = "test-token";
      const namespace = socketClient.addNamespace<ClientEvents>(
        "test-namespace",
        {
          session: {
            getToken: jest.fn().mockResolvedValue(mockToken),
          },
        },
      );

      namespace._connect();

      expect(mockSocket.io).toHaveBeenCalledWith(
        "http://test.com/test-namespace",
        expect.objectContaining({
          extraHeaders: { "X-Namespace": "test-namespace" },
          transports: ["websocket"],
        }),
      );
    });

    it("should handle an event call", async () => {
      const namespace =
        socketClient.addNamespace<ClientEvents>("test-namespace");
      await namespace.testEvent("arg1");

      expect(namespace._socket!.emitWithAck).toHaveBeenCalledWith(
        "testEvent",
        "arg1",
      );
    });

    it("should store and restore cached responses", async () => {
      let cachedValue: Record<string, SocketCacheEntry> = {
        'test-namespace/testEvent ["arg2"]': freshEntry({ data: "cached" }),
      };
      const storage = buildStubStorage(cachedValue);
      const namespace = socketClient.addNamespace<ClientEvents>(
        "test-namespace",
        {
          cache: {
            ttl: 1,
            storage,
          },
        },
      );
      const cachedResponse = await namespace.testEvent("arg2");
      expect(cachedResponse).toEqual({ data: "cached" });

      const response = await namespace.testEvent("arg1");
      expect(response).toEqual({ data: "test" });
    });

    it("should not use cached responses through _cache(false)", async () => {
      const cachedValue: Record<string, SocketCacheEntry> = {
        'test-namespace/testEvent ["arg2"]': freshEntry("cached"),
      };

      const debugSpy = jest.spyOn(console, "debug");

      const namespace = socketClient.addNamespace<ClientEvents>(
        "test-namespace",
        {
          cache: {
            ttl: 1,
            storage: buildStubStorage(cachedValue),
          },
        },
      );

      const response = await namespace._cache(false).testEvent("arg2");
      expect(response).toEqual({ data: "test" });
      expect(debugSpy.mock.calls.map(removeTimestamps)).toEqual([
        'test-namespace/testEvent("arg2") called without token',
        'test-namespace/testEvent("arg2") responded',
      ]);
    });

    it("should keep the state of the data loader", async () => {
      const cachedValue: Record<string, SocketCacheEntry> = {
        'test-namespace/testEvent ["arg2"]': freshEntry("cached"),
      };
      const namespace = socketClient.addNamespace<ClientEvents>(
        "test-namespace",
        {
          cache: {
            ttl: 1,
            storage: buildStubStorage(cachedValue),
          },
        },
      );

      await socketClient.cacheHydrator.run(
        () =>
          namespace.testEvent("arg2").then(() => {
            expect(
              JSON.parse(
                JSON.stringify(
                  socketClient.cacheHydrator.state.value?.cachedCallsDone,
                ),
              ),
            ).toEqual(['test-namespace/testEvent("arg2")']);
          }),
        () => {
          // Kept while hydrating: it is what hydratedCallsDoneAmount counts against.
          expect(socketClient.cacheHydrator.state.value).toMatchObject({
            mode: "HYDRATE",
            cachedCallsDone: ['test-namespace/testEvent("arg2")'],
          });
        },
      );
    });
  });

  describe("cache expiry", () => {
    const cacheKey = 'test-namespace/testEvent ["arg2"]';

    /** An entry written `ageMs` ago, as the client itself writes them. */
    const entry = (
      payload: unknown,
      ageMs: number,
      ttl: number,
      staleTtl?: number,
    ): SocketCacheEntry => ({
      data: payload,
      createdAt: Date.now() - ageMs,
      ttl,
      staleTtl,
    });

    /** Runs a namespace against an unstorage memory storage and a scripted socket. */
    const withMemoryStorage = async ({
      ttl,
      staleTtl,
      seed,
      offline = false,
    }: {
      ttl: number | ((event: string, args: unknown[]) => number);
      staleTtl?: number | ((event: string, args: unknown[]) => number);
      seed?: SocketCacheEntry;
      offline?: boolean;
    }) => {
      mock.module("socket.io-client", () => ({
        io: jest.fn(() => {
          const socket: Record<string, unknown> = {
            connect: jest.fn(() => socket),
            onAny: jest.fn(() => socket),
            emit: jest.fn(),
            emitWithAck: jest.fn().mockResolvedValue({ data: "test" }),
            on: jest.fn((event: string, handler: (e: Error) => void) => {
              if (offline && event === "connect_error") {
                handler(new Error("offline"));
              }
              return socket;
            }),
          };
          return socket;
        }),
      }));

      const storage = createStorage<SocketCacheEntry>();
      const client = new SocketClient("http://test.com/");
      const namespace = client.addNamespace<ClientEvents>("test-namespace", {
        cache: { ttl, staleTtl, storage },
      });
      if (seed) await storage.setItem(cacheKey, seed);
      return { client, namespace, storage };
    };

    it("should write the configured ttl and staleTtl alongside the entry", async () => {
      const { namespace, storage } = await withMemoryStorage({
        ttl: 5000,
        staleTtl: 60000,
      });

      await namespace.testEvent("arg1");

      const stored = await storage.getItem('test-namespace/testEvent ["arg1"]');
      expect(stored?.ttl).toBe(5000);
      expect(stored?.staleTtl).toBe(60000);
      expect(stored?.data).toEqual({ data: "test" });
    });

    it("should resolve ttl and staleTtl given as functions", async () => {
      const { namespace, storage } = await withMemoryStorage({
        ttl: (event) => (event === "testEvent" ? 1234 : 0),
        staleTtl: (_event, args) => (args.length === 1 ? 4321 : 0),
      });

      await namespace.testEvent("arg1");

      const stored = await storage.getItem('test-namespace/testEvent ["arg1"]');
      expect(stored?.ttl).toBe(1234);
      expect(stored?.staleTtl).toBe(4321);
    });

    it("should serve an entry that is still within its ttl", async () => {
      const { namespace } = await withMemoryStorage({
        ttl: 5000,
        seed: entry({ data: "cached" }, 10, 5000),
      });

      expect(await namespace.testEvent("arg2")).toEqual({ data: "cached" });
    });

    it("should refetch once the ttl elapsed and no staleTtl is set", async () => {
      const { namespace } = await withMemoryStorage({
        ttl: 100,
        seed: entry({ data: "cached" }, 500, 100),
      });

      expect(await namespace.testEvent("arg2")).toEqual({ data: "test" });
    });

    it("should drop an entry once both ttl and staleTtl elapsed", async () => {
      const { namespace, storage } = await withMemoryStorage({
        ttl: 100,
        staleTtl: 100,
        seed: entry({ data: "cached" }, 500, 100, 100),
      });
      const removeSpy = jest.spyOn(storage, "removeItem");

      await namespace.testEvent("arg2");

      expect(removeSpy).toHaveBeenCalledWith(cacheKey);
    });

    it("should refetch an expired entry while online, even within staleTtl", async () => {
      const { namespace } = await withMemoryStorage({
        ttl: 100,
        staleTtl: 5000,
        seed: entry({ data: "cached" }, 500, 100, 5000),
      });

      expect(await namespace.testEvent("arg2")).toEqual({ data: "test" });
    });

    it("should serve an expired entry within staleTtl while offline", async () => {
      const { namespace } = await withMemoryStorage({
        ttl: 100,
        staleTtl: 5000,
        seed: entry({ data: "cached" }, 500, 100, 5000),
        offline: true,
      });

      expect(await namespace.testEvent("arg2")).toEqual({ data: "cached" });
    });

    it("should refetch offline once staleTtl elapsed too", async () => {
      const { namespace } = await withMemoryStorage({
        ttl: 100,
        staleTtl: 5000,
        seed: entry({ data: "cached" }, 9000, 100, 5000),
        offline: true,
      });

      expect(await namespace.testEvent("arg2")).toEqual({ data: "test" });
    });

    it("should serve an expired entry within staleTtl while priming the cache", async () => {
      const { client, namespace } = await withMemoryStorage({
        ttl: 100,
        staleTtl: 5000,
        seed: entry({ data: "cached" }, 500, 100, 5000),
      });

      await client.cacheHydrator.run(
        async () => {
          expect(await namespace.testEvent("arg2")).toEqual({ data: "cached" });
        },
        () => {},
      );
    });

    it("should merge a per-call ttl over the namespace settings", async () => {
      const { namespace, storage } = await withMemoryStorage({
        ttl: 5000,
        staleTtl: 60000,
      });

      await namespace._cache({ ttl: 1234 }).testEvent("arg1");

      const stored = await storage.getItem('test-namespace/testEvent ["arg1"]');
      expect(stored?.ttl).toBe(1234);
      expect(stored?.staleTtl).toBe(60000);
    });

    it("should resolve a per-call ttl given as a function", async () => {
      const { namespace, storage } = await withMemoryStorage({ ttl: 5000 });

      await namespace
        ._cache({ ttl: (_event, args) => args.length * 100 })
        .testEvent("arg1");

      const stored = await storage.getItem('test-namespace/testEvent ["arg1"]');
      expect(stored?.ttl).toBe(100);
    });

    it("should skip the events the namespace disables the cache for", async () => {
      const storage = createStorage<SocketCacheEntry>();
      await storage.setItem(cacheKey, entry({ data: "cached" }, 10, 5000));
      const namespace = new SocketClient(
        "http://test.com/",
      ).addNamespace<ClientEvents>("test-namespace", {
        cache: {
          ttl: 5000,
          storage,
          disableCache: (event) => event === "testEvent",
        },
      });

      expect(await namespace.testEvent("arg2")).toEqual({ data: "test" });
    });
  });

  describe("per-call cache on a namespace without a cache", () => {
    it("should cache a call given both a storage and a ttl", async () => {
      const namespace =
        socketClient.addNamespace<ClientEvents>("test-namespace");
      const cached = namespace._cache({
        storage: createStorage<SocketCacheEntry>(),
        ttl: 60_000,
      });

      await cached.testEvent("arg1");
      await cached.testEvent("arg1");

      expect(namespace._socket!.emitWithAck).toHaveBeenCalledTimes(1);
    });

    it("should not cache a call given a ttl alone", async () => {
      const namespace =
        socketClient.addNamespace<ClientEvents>("test-namespace");

      await namespace._cache({ ttl: 60_000 }).testEvent("arg1");
      await namespace._cache({ ttl: 60_000 }).testEvent("arg1");

      expect(namespace._socket!.emitWithAck).toHaveBeenCalledTimes(2);
    });
  });

  describe("cache storage", () => {
    const cacheKey = 'test-namespace/testEvent ["arg1"]';

    it("should still resolve the call when the cache write fails", async () => {
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      const namespace = socketClient.addNamespace<ClientEvents>(
        "test-namespace",
        {
          cache: {
            ttl: 60_000,
            storage: {
              getItem: () => undefined,
              setItem: () => {
                throw new DOMException("full", "QuotaExceededError");
              },
              removeItem: jest.fn(),
            },
          },
        },
      );

      expect(await namespace.testEvent("arg1")).toEqual({ data: "test" });
      expect(warnSpy).toHaveBeenCalled();
      warnSpy.mockRestore();
    });
  });

  describe("error handling", () => {
    beforeEach(() => {
      mock.module("socket.io-client", () => mockSocket);
      socketClient = new SocketClient("http://test.com/");
    });

    it("should handle connect error", () => {
      const errorSpy = jest.spyOn(console, "error");
      const error = new Error("connection failed");

      socketClient.onConnectError(error, "test-namespace");

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("test-namespace: connect_error"),
      );
    });

    const withAckResponse = (response: unknown) => {
      mock.module("socket.io-client", () => ({
        io: jest.fn(() => ({
          connect: jest.fn().mockReturnThis(),
          on: jest.fn().mockReturnThis(),
          onAny: jest.fn().mockReturnThis(),
          emit: jest.fn(),
          emitWithAck: jest.fn().mockResolvedValue(response),
        })),
      }));
      return new SocketClient("http://test.com/").addNamespace<ClientEvents>(
        "test-namespace",
      );
    };

    /** Resolves the rejection of `call`, narrowed to its payload type. */
    const rejectionOf = async <P extends { error: string }>(
      call: Promise<unknown>,
    ): Promise<SocketCallError<P> & P> => {
      try {
        await call;
      } catch (e) {
        if (e instanceof SocketCallError) return e as SocketCallError<P> & P;
        throw e;
      }
      throw new Error("expected the call to reject");
    };

    it("should reject an error payload as a SocketCallError", async () => {
      const namespace = withAckResponse({ error: "test error" });

      const thrown = await rejectionOf(namespace.failingEvent("arg1"));

      expect(thrown).toBeInstanceOf(SocketCallError);
      expect(thrown).toBeInstanceOf(Error);
      expect(thrown.name).toBe("SocketCallError");
      expect(thrown.stack).toBeDefined();
    });

    it("should compose a message reporters can group on", async () => {
      const namespace = withAckResponse({ error: "test error" });

      const thrown = await rejectionOf(namespace.failingEvent("arg1"));

      expect(thrown.message).toBe("test-namespace/failingEvent: test error");
      expect(thrown.namespace).toBe("test-namespace");
      expect(thrown.event).toBe("failingEvent");
    });

    it("should prefer a ScopedError's own message", async () => {
      const namespace = withAckResponse({
        error: "invalid_username",
        message: "This username is already taken",
        selector: "#username",
      });

      const thrown = await rejectionOf<ScopedError<"invalid_username">>(
        namespace.failingEvent("arg1"),
      );

      expect(thrown.message).toBe("This username is already taken");
      expect(thrown.selector).toBe("#username");
    });

    it("should keep the payload readable by destructuring", async () => {
      const namespace = withAckResponse({
        error: "test error",
        errorDetails: "details",
      });

      const { error, errorDetails } = await rejectionOf<{
        error: "test error";
        errorDetails: string;
      }>(namespace.failingEvent("arg1"));

      expect(error).toBe("test error");
      expect(errorDetails).toBe("details");
    });

    it("should expose the untouched payload", async () => {
      const payload = { error: "test error", errorDetails: "details" };
      const namespace = withAckResponse(payload);

      const thrown = await rejectionOf(namespace.failingEvent("arg1"));

      expect(thrown.payload).toEqual(payload);
    });

    it("should clear _ongoingCalls when the call rejects", async () => {
      const namespace = withAckResponse({ error: "test error" });

      await rejectionOf(namespace.failingEvent("arg1"));

      expect(namespace._ongoingCalls.value).toEqual([]);
    });

    it("should not reject a successful response", async () => {
      const namespace = withAckResponse({ data: "ok" });

      await expect(namespace.testEvent("arg1")).resolves.toEqual({
        data: "ok",
      });
    });
  });

  describe("call modifiers", () => {
    it("should send an object argument as-is, even with a disableCache key", async () => {
      const namespace =
        socketClient.addNamespace<ClientEvents>("test-namespace");

      await namespace.objectEvent({ disableCache: true });

      expect(namespace._socket!.emitWithAck).toHaveBeenCalledWith(
        "objectEvent",
        { disableCache: true },
      );
    });

    it("should emit volatile events without an ack", () => {
      const namespace =
        socketClient.addNamespace<ClientEvents>("test-namespace");

      namespace._volatile.testEvent("arg1");

      const socket = namespace._socket!;
      expect(socket.volatile.emit).toHaveBeenCalledWith("testEvent", "arg1");
      expect(socket.emitWithAck).not.toHaveBeenCalled();
      expect(namespace._ongoingCalls.value).toEqual([]);
    });

    it("should apply a timeout and a cache override together", async () => {
      const cachedValue: Record<string, SocketCacheEntry> = {
        'test-namespace/testEvent ["arg2"]': freshEntry({ data: "cached" }),
      };
      const namespace = socketClient.addNamespace<ClientEvents>(
        "test-namespace",
        { cache: { ttl: 60_000, storage: buildStubStorage(cachedValue) } },
      );

      const response = await namespace
        ._timeout(5000)
        ._cache(false)
        .testEvent("arg2");

      expect(response).toEqual({ data: "test" });
      expect(namespace._socket!.timeout).toHaveBeenCalledWith(5000);
    });

    it("should reject with TIMEOUT when no answer comes in time", async () => {
      mock.module("socket.io-client", () => ({
        io: jest.fn(() => {
          const socket = {
            on: jest.fn(() => socket),
            onAny: jest.fn(() => socket),
            timeout: jest.fn(() => ({
              emitWithAck: jest
                .fn()
                .mockRejectedValue(new Error("operation has timed out")),
            })),
          };
          return socket;
        }),
      }));
      const namespace = new SocketClient(
        "http://test.com/",
      ).addNamespace<ClientEvents>("test-namespace");

      const rejection = await namespace
        ._timeout(10)
        .testEvent("arg1")
        .then(
          () => undefined,
          (e) => e,
        );

      expect(rejection).toBeInstanceOf(SocketCallError);
      expect(rejection?.error).toBe(TIMEOUT_ERROR);
      expect(namespace._ongoingCalls.value).toEqual([]);
    });
  });

  describe("server-sent event listeners", () => {
    type ServerSentEvents = {
      showReminder: (message: string) => void;
      askConfirmation: (question: string) => boolean;
    };

    const registered = (socket: { on: { mock: { calls: unknown[][] } } }) =>
      Object.fromEntries(
        socket.on.mock.calls.filter(
          ([event]) => !String(event).startsWith("connect"),
        ),
      ) as Record<string, (...args: unknown[]) => Promise<void>>;

    it("should register a listener assigned before connecting", () => {
      const namespace = socketClient.addNamespace<
        ClientEvents,
        ServerSentEvents
      >("test-namespace");

      namespace.showReminder = () => {};
      namespace._connect();

      expect(Object.keys(registered(namespace._socket as any))).toEqual([
        "showReminder",
      ]);
    });

    it("should replace a listener instead of stacking it", () => {
      const namespace = socketClient.addNamespace<
        ClientEvents,
        ServerSentEvents
      >("test-namespace");
      namespace._connect();
      const socket = namespace._socket as any;

      namespace.showReminder = () => {};
      const first = registered(socket).showReminder;
      namespace.showReminder = () => {};

      expect(socket.off).toHaveBeenCalledWith("showReminder", first);
      expect(
        socket.on.mock.calls.filter(([e]: [string]) => e === "showReminder"),
      ).toHaveLength(2);
    });

    it("should remove a listener assigned undefined", () => {
      const namespace = socketClient.addNamespace<
        ClientEvents,
        ServerSentEvents
      >("test-namespace");

      namespace.showReminder = () => {};
      namespace.showReminder = undefined;
      namespace._connect();

      expect(registered(namespace._socket as any)).toEqual({});
    });

    it("should answer the server's ack with the listener's return value", async () => {
      const namespace = socketClient.addNamespace<
        ClientEvents,
        ServerSentEvents
      >("test-namespace");
      namespace.askConfirmation = async (question) => question === "ok?";
      namespace._connect();
      const ack = jest.fn();

      await registered(namespace._socket as any).askConfirmation("ok?", ack);

      expect(ack).toHaveBeenCalledWith(true);
    });

    it("should log a throwing listener and leave the ack to the server's timeout", async () => {
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const namespace = socketClient.addNamespace<
        ClientEvents,
        ServerSentEvents
      >("test-namespace");
      namespace.askConfirmation = () => {
        throw new Error("boom");
      };
      namespace._connect();
      const ack = jest.fn();

      await registered(namespace._socket as any).askConfirmation("?", ack);

      expect(ack).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalled();
      errorSpy.mockRestore();
    });
  });

  describe("connection", () => {
    /** The handler the namespace registered for a socket event. */
    const handlerOf = (socket: unknown, event: string) =>
      (
        socket as { on: { mock: { calls: [string, Function][] } } }
      ).on.mock.calls
        .filter(([name]) => name === event)
        .map(([, handler]) => handler);

    it("should pass socket options over the defaults, namespace ones last", () => {
      const client = new SocketClient("http://test.com/", {
        socketOptions: {
          transports: ["polling"],
          path: "/client",
          extraHeaders: { "X-App": "demo" },
        },
      });
      const namespace = client.addNamespace<ClientEvents>("test-namespace", {
        socketOptions: { path: "/namespace" },
      });

      namespace._connect();

      expect(mockSocket.io).toHaveBeenLastCalledWith(
        "http://test.com/test-namespace",
        expect.objectContaining({
          timeout: 1000,
          transports: ["polling"],
          path: "/namespace",
          extraHeaders: { "X-Namespace": "test-namespace", "X-App": "demo" },
        }),
      );
    });

    it("should log through the given logger only", async () => {
      const logger = {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      };
      // Earlier tests leave their console spies in place, with their calls.
      const consoleSpies = (["log", "debug", "info"] as const).map((level) =>
        jest.spyOn(console, level).mockClear(),
      );
      const namespace = new SocketClient("http://test.com/", {
        logger,
      }).addNamespace<ClientEvents>("test-namespace");

      await namespace.testEvent("arg1");

      expect(logger.info).toHaveBeenCalled();
      expect(logger.debug).toHaveBeenCalled();
      for (const spy of consoleSpies) {
        expect(spy).not.toHaveBeenCalled();
        spy.mockRestore();
      }
    });

    it("should register a single connect_error handler, however many calls", async () => {
      const namespace =
        socketClient.addNamespace<ClientEvents>("test-namespace");

      await namespace.testEvent("arg1");
      await namespace.testEvent("arg2");
      await namespace.testEvent("arg3");

      expect(handlerOf(namespace._socket, "connect_error")).toHaveLength(1);
    });

    it("should prefer the namespace's connection callbacks", () => {
      const onConnectError = jest.fn();
      const onConnected = jest.fn();
      const clientOnConnected = jest.fn();
      socketClient.onConnected = clientOnConnected;
      const namespace = socketClient.addNamespace<ClientEvents>(
        "test-namespace",
        { onConnectError, onConnected },
      );
      namespace._connect();

      handlerOf(namespace._socket, "connect")[0]();
      handlerOf(namespace._socket, "connect_error")[0](new Error("down"));

      expect(onConnected).toHaveBeenCalledWith("test-namespace");
      expect(clientOnConnected).not.toHaveBeenCalled();
      expect(onConnectError).toHaveBeenCalledWith(
        new Error("down"),
        "test-namespace",
        undefined,
      );
    });

    it("should report offline_no_cache for the call left without data", () => {
      const onConnectError = jest.fn();
      mock.module("socket.io-client", () => ({
        io: jest.fn(() => {
          const socket = {
            on: jest.fn(() => socket),
            onAny: jest.fn(() => socket),
            emitWithAck: jest.fn(() => new Promise(() => {})),
          };
          return socket;
        }),
      }));
      const namespace = new SocketClient(
        "http://test.com/",
      ).addNamespace<ClientEvents>("test-namespace", { onConnectError });

      void namespace.testEvent("arg1");

      return Promise.resolve().then(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        handlerOf(namespace._socket, "connect_error")[0](
          new Error("websocket error"),
        );
        expect(onConnectError).toHaveBeenCalledWith(
          { message: "offline_no_cache", name: "offline_no_cache" },
          "test-namespace",
          "testEvent",
        );
      });
    });

    it("should name the latest pending call when an earlier namesake was answered", async () => {
      const onConnectError = jest.fn();
      const { answer, tick } = mockDeferredSocket();
      const namespace = new SocketClient(
        "http://test.com/",
      ).addNamespace<ClientEvents>("test-namespace", { onConnectError });

      const first = namespace.testEvent("a1");
      void namespace.failingEvent("b");
      void namespace.testEvent("a2");
      await tick();
      answer(0);
      await first;
      handlerOf(namespace._socket, "connect_error")[0](
        new Error("websocket error"),
      );

      expect(onConnectError).toHaveBeenCalledWith(
        { message: "offline_no_cache", name: "offline_no_cache" },
        "test-namespace",
        "testEvent",
      );
    });

    it("should connect a socket created with autoConnect: false", () => {
      const namespace = new SocketClient("http://test.com/", {
        socketOptions: { autoConnect: false },
      }).addNamespace<ClientEvents>("test-namespace");

      namespace._connect();

      expect(namespace._socket!.connect).toHaveBeenCalled();
    });

    it("should disconnect, then reconnect with the same listeners", () => {
      const namespace = socketClient.addNamespace<
        ClientEvents,
        { showReminder: (message: string) => void }
      >("test-namespace");
      namespace.showReminder = () => {};
      namespace._connect();
      const first = namespace._socket!;

      namespace._disconnect();

      expect(first.disconnect).toHaveBeenCalled();
      expect(namespace._socket).toBeUndefined();

      namespace._connect();

      expect(namespace._socket).not.toBe(first);
      expect(handlerOf(namespace._socket, "showReminder")).toHaveLength(1);
    });

    it("should keep an active socket on a second _connect()", () => {
      const namespace = socketClient.addNamespace<
        ClientEvents,
        { showReminder: (message: string) => void }
      >("test-namespace");
      namespace.showReminder = () => {};
      namespace._connect();
      const first = namespace._socket as any;
      first.active = true;

      namespace._connect();

      expect(namespace._socket).toBe(first);
      expect(first.disconnect).not.toHaveBeenCalled();
      expect(handlerOf(first, "showReminder")).toHaveLength(1);
    });

    it("should replace an inactive socket on _connect()", () => {
      const namespace = socketClient.addNamespace<
        ClientEvents,
        { showReminder: (message: string) => void }
      >("test-namespace");
      namespace.showReminder = () => {};
      namespace._connect();
      const first = namespace._socket!;

      namespace._connect();

      expect(first.disconnect).toHaveBeenCalled();
      expect(namespace._socket).not.toBe(first);
      expect(handlerOf(namespace._socket, "showReminder")).toHaveLength(1);
    });

    it("should emit on the call's socket when disconnected while awaiting the token", async () => {
      let resolveToken!: (token: string) => void;
      const namespace = socketClient.addNamespace<ClientEvents>(
        "test-namespace",
        {
          session: {
            getToken: () =>
              new Promise<string>((resolve) => (resolveToken = resolve)),
          },
        },
      );

      const pending = namespace.testEvent("arg1");
      const first = namespace._socket!;
      namespace._disconnect();
      resolveToken("token");

      expect(await pending).toEqual({ data: "test" });
      expect(first.emitWithAck).toHaveBeenCalledWith("testEvent", "arg1");
    });

    it("should not report a disconnection as a timeout", async () => {
      const disconnected = new Error("socket has been disconnected");
      mock.module("socket.io-client", () => ({
        io: jest.fn(() => {
          const socket = {
            on: jest.fn(() => socket),
            onAny: jest.fn(() => socket),
            timeout: jest.fn(() => ({
              emitWithAck: jest.fn().mockRejectedValue(disconnected),
            })),
          };
          return socket;
        }),
      }));
      const namespace = new SocketClient(
        "http://test.com/",
      ).addNamespace<ClientEvents>("test-namespace");

      await expect(namespace._timeout(1000).testEvent("arg1")).rejects.toBe(
        disconnected,
      );
    });
  });

  describe("stringifyEventParameters", () => {
    it("should truncate long strings", () => {
      const longString = "a".repeat(60);
      const result = stringifyEventParameters([longString]);
      expect(result).toBe(JSON.stringify("a".repeat(50) + "..."));
    });

    it("should truncate long objects", () => {
      const input = {
        short: "value",
        long: "a".repeat(40),
        nested: {
          deeper: "b".repeat(40),
        },
      };
      const result = stringifyEventParameters([input]);
      expect(result).toBe(
        '{"short":"value","long":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","nested":{"deeper":"bbbbbbbbbbbbb...',
      );
    });

    it("should not truncate short strings", () => {
      const shortString = "hello";
      const result = stringifyEventParameters([shortString]);
      expect(result).toBe(JSON.stringify(shortString));
    });

    it("should handle arrays recursively", () => {
      const input = ["short", "a".repeat(60), ["nested", "b".repeat(60)]];
      const result = stringifyEventParameters([input]);
      expect(result).toBe(
        '["short","aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa...",["nested","bbbbbbbbbbbbbbbbbbbbbbbb...',
      );
    });

    it("should handle objects recursively", () => {
      const input = {
        short: "value",
        long: "a".repeat(60),
        nested: {
          deep: "b".repeat(60),
        },
      };
      const result = stringifyEventParameters([input]);
      expect(result).toBe(
        '{"short":"value","long":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa...","nested":{"deep":"bb...',
      );
    });

    it("should preserve primitive types", () => {
      const input = {
        number: 42,
        boolean: true,
        null: null,
        string: "hello",
      };
      const result = stringifyEventParameters([input]);
      expect(result).toBe(JSON.stringify(input));
    });
  });
});
