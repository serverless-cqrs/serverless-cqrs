import { ID, ProjectionStore } from "@serverless-cqrs/types";
import { MongoClient, MongoClientOptions, FindOptions } from "mongodb";

const clients: {
  [index: string]: MongoClient;
} = {};

export interface MongodbConfig extends MongoClientOptions {
  uri: string;
  database: string;
}

export const flattenQuery = (obj: Record<string, any>, prefix=''):Record<string, any> => {

  // for each deeply nested key, create key at the root which is a concatenation of all the keys to get there
  // 

// { a: { b: { $c: [1, 2],  } } }
  return Object.keys(obj).reduce((p, key) => {
    const value = obj[key];

    const nextPrefix = `${prefix}${prefix ? '.' : ''}${key}`

    if (
      typeof value == 'object'
      && !Array.isArray(value)
      && !Object.keys(value).some(k => k.startsWith('$')) // exclude objects which have operator keys

    ) 
      return {
        ...p,
        ...flattenQuery(value, nextPrefix)
      }
    

    return {
      ...p,
      [nextPrefix]: value
    }

  }, {})

}

// Query operators that also match documents where the field is absent.
const MATCHES_MISSING = ["$ne", "$nin", "$not", "$exists"];

// True if `value` could match a document that lacks the field being filtered.
// `{ field: null }` and the operators above all match absent fields; plain
// equality, $in, and range operators do not.
export const canMatchMissing = (value: unknown): boolean => {
  if (value === null) return true;
  if (Array.isArray(value)) return value.some(canMatchMissing);
  if (typeof value === "object")
    return Object.entries(value as Record<string, unknown>).some(
      ([k, v]) => MATCHES_MISSING.includes(k) || canMatchMissing(v)
    );
  return false;
};

export const getDb = ({ uri, database, ...config }: MongodbConfig) => {
  if (!clients[uri]) {
    const newClient = new MongoClient(uri, config);
    // Once a client's topology closes (e.g. its first connect attempt failed),
    // the driver never reopens it on subsequent operations — every call throws
    // MongoTopologyClosedError forever. Evict it so the next operation builds
    // a fresh client instead.
    newClient.on("topologyClosed", () => {
      if (clients[uri] === newClient) delete clients[uri];
    });
    clients[uri] = newClient;
  }
  return clients[uri].db(database);
};

interface Result<AggregateShape> {
  _id: string;
  _version: number;
  _state?: AggregateShape;
}

const parseResult = <AggregateShape>({
  _id,
  _version = 0,
  _state,
}: Result<AggregateShape>) => ({
  id: _id,
  version: _version,
  state: _state,
});

// the checkpoint lives in the "versionLock" collection under _state, where the
// old version lock kept lastCommitId, so existing checkpoints carry over. _version
// isn't read anymore, but every write still increments it: the old version lock only
// saves over a lower _version, so without one, code from before checkpoints (after a
// rollback, or old workers mid-deploy) would fail every save with a duplicate key.
interface Checkpoint {
  _id: string;
  _state?: string;
  _version?: number;
}

const DUPLICATE_KEY = 11000;
const NAMESPACE_NOT_FOUND = 26;

interface BuildParams {
  entityName: string;
}

export function build<AggregateShape>(
  { entityName }: BuildParams,
  config: MongodbConfig
): ProjectionStore<AggregateShape> {
  // Resolve db/collection handles per operation (they're cheap namespace
  // wrappers, no I/O) so that operations always go through the client cache —
  // if a poisoned client was evicted, the next operation gets a fresh one.
  const collection = () => getDb(config).collection<Result<AggregateShape>>(entityName);
  const versionLock = () => getDb(config).collection<Checkpoint>("versionLock");

  return {
    set: async ({ id, version, state }) => {
        await collection().replaceOne(
          { _id: id, _version: { $lt: version } },
          { _version: version, ...(state && { _state: state }) },
          { upsert: true }
        );
    },
    get: async (id, options) => {
      // A replica may answer only a read that says it needn't be consistent: it can be a moment
      // behind the primary. The read model's upkeep never says so, so it reads the primary.
      const res = await collection().findOne(
        { _id: id },
        options?.consistentRead === false ? { readPreference: "secondaryPreferred" } : {}
      );
      if (!res) return;

      return parseResult(res);
    },
    reset: async () => {
      // dropping takes the same time however big the collection is, but it takes the
      // indexes with it, including the _state.* ones search depends on. They aren't defined
      // in code, so copy them off the collection first and recreate them after the drop.
      // If this dies in between, they're gone, and a retry won't bring them back.
      let indexes;
      try {
        indexes = await collection().indexes();
      } catch (err: any) {
        // the collection doesn't exist, so there's nothing to reset
        if (err?.code === NAMESPACE_NOT_FOUND) return;
        throw err;
      }

      await getDb(config).dropCollection(entityName);

      // the _id index comes back with the collection. createIndexes ignores the fields
      // listIndexes adds, like v and ns.
      const secondary = indexes.filter(({ name }) => name !== "_id_");
      if (secondary.length > 0) await collection().createIndexes(secondary);
    },

    setCheckpoint: async (commitId) => {
      await versionLock().updateOne(
        { _id: entityName },
        { $set: { _state: commitId }, $inc: { _version: 1 } },
        { upsert: true }
      );
    },
    getCheckpoint: async () => {
      // use readPreference primary to ensure we always read the latest checkpoint, even if we're connected to a replica set
      // because we process commits sequentially, we can be sure that if the checkpoint is updated, it will be available on the primary by the time we read it
      const res = await versionLock().findOne({ _id: entityName }, { readPreference: "primary"});
      return res?._state;
    },
    batchGet: async (ids, options) => {
      const res = await collection()
        .find(
          {
            _id: {
              $in: ids,
            },
          },
          options?.consistentRead === false ? { readPreference: "secondaryPreferred" } : {}
        )
        .toArray();

      return res.map(parseResult);
    },
    batchWrite: async (obj, { overwriteSameVersion = false } = {}) => {
      const ids = Object.keys(obj);
      if (ids.length === 0) return { conflicts: [] };

      const params = ids.map((id) => {
        const { version, state } = obj[id];
          return {
            replaceOne: {
              filter: {
                _id: id,
                _version: overwriteSameVersion ? { $lte: version } : { $lt: version },
              },
              replacement: { _id: id, _version: version, ...(state && { _state: state }) },
              upsert: true,
            },
          };
      });

      // when the stored version is too new, the filter misses and the upsert tries to insert
      // a second document with the same _id, which fails with a duplicate key error. Those
      // are the conflicts. ordered: false keeps going past them to write the rest.
      try {
        await collection().bulkWrite(params, { ordered: false });
        return { conflicts: [] };
      } catch (err: any) {
        if (!err?.writeErrors) throw err;

        const writeErrors = [].concat(err.writeErrors) as { code: number; index: number }[];
        if (writeErrors.some((e) => e.code !== DUPLICATE_KEY)) throw err;

        return { conflicts: writeErrors.map((e) => ids[e.index]) as ID[] };
      }
    },
    search: async (params) => {
      if (params.rawSearch) throw new Error("rawSearchNotSupported");
      
      const hasFilter =
        !!params.filter && Object.keys(params.filter).length > 0;
      const filterParams = hasFilter
        ? flattenQuery({ _state: params.filter })
        : params.rawQuery;

      // `{ _state: { $exists: true } }` excludes tombstones — documents left
      // holding only _id/_version after a delete. It is only *required* when
      // the filter could itself match one: negation operators and null
      // equality match absent fields, plain equality and $in do not.
      const needsStateGuard = !hasFilter || canMatchMissing(params.filter);

      const stateGuard = { _state: { $exists: true } };
      const base: any[] = [];
      if (filterParams) base.push(filterParams);

      const combine = (conditions: any[]): any =>
        conditions.length > 1 ? { $and: conditions } : conditions[0] ?? {};

      // The count omits the guard wherever correctness allows. No _state.*
      // index can answer $exists on _state, so including it costs a document
      // fetch per index entry (IXSCAN, ~670us each) instead of a covered scan
      // (IXONLYSCAN, ~1us each) — 39.6s versus 87ms on the prod policy
      // collection, for the same 58k rows.
      const countFilter = combine(needsStateGuard ? [...base, stateGuard] : base);

      // The find always keeps it, and must. Several _state.* indexes are
      // partial on exactly `{ _state: { $exists: true } }`, and DocumentDB
      // only considers a partial index when the query carries a predicate
      // satisfying that filter. Drop the guard and every one of them becomes
      // ineligible, so a sort on a partially-indexed field loses its stream
      // and falls back to scanning all matches into a blocking SORT.
      //
      // Measured on prod policy, filtering status and sorting createdAt:
      //   without the guard: 43/43 finds took LIMIT_SKIP->SORT->IXSCAN on an
      //     unrelated index, 262ms-57.6s, never once touching
      //     _state.createdAt_-1
      //   with the guard: LIMIT_SKIP->IXSCAN on _state.createdAt_-1, no SORT
      //     stage, 69-124ms
      //
      // So this is load-bearing, not redundancy to be tidied away, and it is
      // not a plan hint — a hint on the sort index would not restore
      // eligibility.
      //
      // The guard and the partial filter are a pair. An index whose
      // partialFilterExpression is exactly this predicate proves it for every
      // entry it holds, so the planner can stream that index without fetching
      // each document to re-check $exists — nothing in a _state.* index can
      // answer it. A new index meant to serve a sort therefore wants to be
      // PARTIAL on this same expression; non-partial is NOT the safe default.
      // A cluster migration on 2026-09-22 recreated _state.createdAt_-1
      // without the partial filter, and this query — guard still present,
      // index still present — went from 69-124ms to 4.8-67s, the planner
      // abandoning it to blocking-sort all 61,459 matches instead.
      //
      // The count is the mirror image: countFilter omits the guard, so an
      // index serving it must be non-partial to be eligible at all
      // (_state.status_1, ~173ms via IXONLYSCAN). Different filters, different
      // indexes, both satisfied.
      const findFilter = combine([...base, stateGuard]);

      let options: FindOptions = {};
      if (params.pagination) {
        const { page, perPage } = params.pagination;
        options.skip = (page - 1) * perPage;
        options.limit = perPage;
      }

      if (params.sort) {
        let { field, order } = params.sort;

        if (field == "id") field = "_id";
        else field = "_state." + field;

        options.sort = [field, order.toLowerCase()];
      }
      const readFrom = params.consistentRead === false ? { readPreference: "secondaryPreferred" as const } : {};
      // withTotal: false skips the count. Even IXONLYSCAN reads an index entry per match, and
      // a filter no single index covers fetches a document per match instead, so for a caller
      // paging through results it can cost far more than the page.
      const total =
        params.withTotal === false ? undefined : await collection().countDocuments(countFilter, readFrom);
      const results = await collection().find(findFilter, { ...options, ...readFrom }).toArray();

      return {
        data: results.map(parseResult),
        ...(total !== undefined && { total }),
      };
    },
  };
}
