// 极简内存数据库,模拟 wx-server-sdk 的 db 链式调用(仅覆盖被测云函数用到的路径)
// fixtures: { 集合名: [文档, ...] }
// - where 支持浅层等值 + in/neq/gt/lt/exists 命令
// - add 强制 _id 唯一(幂等写入模式依赖这一点,与真库行为一致)
// - update 支持 inc 命令与 'stats.done' 式点号路径
function fakeDb(fixtures, state) {
  // 事务测试需要一个很小的乐观提交模型:每个事务拿到独立快照,提交时只有
  // 在快照创建后没有别的写入才可以整体替换。真云库会用自己的冲突检测与
  // 锁实现同样的原子边界,这里不试图复刻其内部调度,只验证业务不会依赖
  // "先写 A 再补偿 B" 的窗口。
  const dbState = state || { revision: 0 }

  const cmd = {
    in: (v) => ({ __cmd: 'in', v }),
    neq: (v) => ({ __cmd: 'neq', v }),
    gt: (v) => ({ __cmd: 'gt', v }),
    lt: (v) => ({ __cmd: 'lt', v }),
    exists: (v) => ({ __cmd: 'exists', v }),
    inc: (v) => ({ __cmd: 'inc', v }),
    pull: (v) => ({ __cmd: 'pull', v })
  }
  // 点号字段按真库路径读取;Date 按时间值比较,其余严格相等
  const valEq = (a, b) => {
    if (a instanceof Date || b instanceof Date) {
      return a != null && b != null && new Date(a).getTime() === new Date(b).getTime()
    }
    return a === b
  }
  const setPath = (obj, dotted, val) => {
    const parts = dotted.split('.')
    let o = obj
    for (const p of parts.slice(0, -1)) o = o[p] = o[p] || {}
    o[parts[parts.length - 1]] = val
  }
  const getPath = (obj, dotted) => dotted.split('.').reduce((o, p) => (o || {})[p], obj)
  const matches = (row, q) => Object.entries(q).every(([k, v]) => {
    const actual = getPath(row, k)
    if (v && v.__cmd === 'in') return v.v.includes(actual)
    if (v && v.__cmd === 'neq') return actual !== v.v
    if (v && v.__cmd === 'gt') return actual > v.v
    if (v && v.__cmd === 'lt') return actual < v.v
    if (v && v.__cmd === 'exists') return (actual !== undefined) === v.v
    return valEq(actual, v)
  })
  const applyUpdate = (row, data) => {
    for (const [k, v] of Object.entries(data)) {
      if (v && v.__cmd === 'inc') setPath(row, k, (getPath(row, k) || 0) + v.v)
      else if (v && v.__cmd === 'pull') setPath(row, k, (getPath(row, k) || []).filter(x => x !== v.v))
      else setPath(row, k, v)
    }
  }

  const replaceFixtures = (snapshot) => {
    const names = new Set([...Object.keys(fixtures), ...Object.keys(snapshot)])
    for (const name of names) {
      const target = fixtures[name] || (fixtures[name] = [])
      const next = snapshot[name] || []
      target.splice(0, target.length, ...structuredClone(next))
    }
  }

  const commitFailure = () => {
    if (!global.__failCommit) return false
    if (typeof global.__failCommit === 'function') return !!global.__failCommit()
    global.__failCommit = false
    return true
  }

  const commitAfterApplyFailure = () => {
    if (!global.__failCommitAfterApply) return false
    if (typeof global.__failCommitAfterApply === 'function') return !!global.__failCommitAfterApply()
    global.__failCommitAfterApply = false
    return true
  }

  return {
    command: cmd,
    serverDate: () => new Date(),
    Geo: { Point: (lng, lat) => ({ type: 'Point', coordinates: [lng, lat] }) },
    async startTransaction() {
      const snapshot = structuredClone(fixtures)
      const baseRevision = dbState.revision
      // 事务内写入自己的快照版本;只有 commit 才触碰根数据库版本。
      const transactionDb = fakeDb(snapshot, { revision: 0 })
      let settled = false
      // @cloudbase/database@1.4.1 的 Transaction 不挂根 Db 的 command/serverDate；
      // 时间表达式和命令必须由根 db 创建，再交给 transaction.collection(...) 写入。
      return {
        collection: transactionDb.collection,
        async commit() {
          if (settled) throw new Error('transaction already settled')
          if (commitFailure()) {
            settled = true
            throw new Error('transaction commit failed (injected)')
          }
          const beforeCommit = global.__beforeTransactionCommit
          if (beforeCommit) {
            delete global.__beforeTransactionCommit
            await beforeCommit()
          }
          if (dbState.revision !== baseRevision) {
            settled = true
            throw new Error('transaction conflict')
          }
          replaceFixtures(snapshot)
          dbState.revision++
          settled = true
          if (commitAfterApplyFailure()) throw new Error('transaction committed but response failed (injected)')
          return {}
        },
        async rollback() {
          settled = true
          return {}
        }
      }
    },
    collection(name) {
      const rows = fixtures[name] || (fixtures[name] = [])
      const query = (filter, opts = {}) => ({
        orderBy: (field, direction = 'asc') => {
          const prev = opts.orders || (opts.order ? [opts.order] : [])
          const next = prev.concat([{ field, direction }])
          return query(filter, Object.assign({}, opts, { order: next[next.length - 1], orders: next }))
        },
        skip: (count = 0) => query(filter, Object.assign({}, opts, { skip: count })),
        limit: (count = rows.length) => query(filter, Object.assign({}, opts, { limit: count })),
        // 读取返回深拷贝:真库的查询结果是快照,不随后续 update 变化(structuredClone 保留 Date)
        async get() {
          // 读故障注入:用于验证“文档不存在”和数据库/权限故障不会混淆。
          if (global.__failGet && global.__failGet(name, filter)) {
            throw new Error('db read failed (injected)')
          }
          let data = rows.filter(r => matches(r, filter))
          const specs = opts.orders || (opts.order ? [opts.order] : [])
          if (specs.length) {
            data = data.slice().sort((a, b) => {
              for (const { field, direction } of specs) {
                const av = a[field]; const bv = b[field]
                const left = av instanceof Date ? av.getTime() : av
                const right = bv instanceof Date ? bv.getTime() : bv
                if (left === right) continue
                return (left < right ? -1 : 1) * (direction === 'desc' ? -1 : 1)
              }
              return 0
            })
          }
          if (opts.skip) data = data.slice(opts.skip)
          if (opts.limit !== undefined) data = data.slice(0, opts.limit)
          return { data: structuredClone(data) }
        },
        async count() { return { total: rows.filter(r => matches(r, filter)).length } },
        async update({ data }) {
          // 故障注入:global.__failUpdate = (集合名, where条件) => bool,命中则抛数据库异常
          if (global.__failUpdate && global.__failUpdate(name, filter)) {
            throw new Error('db update failed (injected)')
          }
          // 条件竞争注入:模拟快照读取后 where 条件已不匹配,不改数据且 updated=0。
          if (global.__forceUpdateMiss && global.__forceUpdateMiss(name, filter, data)) {
            return { stats: { updated: 0 } }
          }
          const hit = rows.filter(r => matches(r, filter))
          hit.forEach(r => applyUpdate(r, data))
          if (hit.length) dbState.revision++
          return { stats: { updated: hit.length } }
        },
        async remove() {
          // 条件批量删除(真库 where().remove());与 doc.remove 共用注入钩子,第二参传 where 条件
          if (global.__failRemove && global.__failRemove(name, filter)) {
            throw new Error('db remove failed (injected)')
          }
          const hit = rows.filter(r => matches(r, filter))
          for (const r of hit) rows.splice(rows.indexOf(r), 1)
          if (hit.length) dbState.revision++
          return { stats: { removed: hit.length } }
        }
      })
      return {
        // 允许不带 where 直接 orderBy/limit/get(admin health、allMasters 等用)
        orderBy: (field, direction) => query({}).orderBy(field, direction),
        limit: (count) => query({}).limit(count),
        skip: (count) => query({}).skip(count),
        get: () => query({}).get(),
        count: () => query({}).count(),
        doc(id) {
          return {
            async get() {
              if (global.__failGet && global.__failGet(name, { _id: id })) {
                throw new Error('db read failed (injected)')
              }
              const row = rows.find(r => r._id === id)
              if (!row) throw new Error('document not found')
              return { data: structuredClone(row) }
            },
            async update({ data }) {
              // 与条件更新共用同一注入钩子,doc 路径以 { _id } 形状传入
              if (global.__failUpdate && global.__failUpdate(name, { _id: id })) {
                throw new Error('db update failed (injected)')
              }
              const row = rows.find(r => r._id === id)
              if (row) applyUpdate(row, data)
              if (row) dbState.revision++
              return { stats: { updated: row ? 1 : 0 } }
            },
            async set({ data }) {
              const i = rows.findIndex(r => r._id === id)
              const doc = Object.assign({ _id: id }, data)
              if (i >= 0) rows[i] = doc; else rows.push(doc)
              dbState.revision++
              return { stats: { updated: i >= 0 ? 1 : 0 } }
            },
            async remove() {
              // 故障注入:global.__failRemove = (集合名, 文档id) => bool,命中则抛数据库异常
              if (global.__failRemove && global.__failRemove(name, id)) {
                throw new Error('db remove failed (injected)')
              }
              const i = rows.findIndex(r => r._id === id)
              if (i >= 0) rows.splice(i, 1)
              if (i >= 0) dbState.revision++
              return { stats: { removed: i >= 0 ? 1 : 0 } }
            }
          }
        },
        where: (q) => query(q),
        async add({ data }) {
          // 故障注入:global.__failNextAdd = true 时下一次 add 抛通用写失败(非 _id 冲突)
          // 也可为 (集合名, data) => bool;函数形态保持钩子,便于定向失败 TRIAGE 事件写入。
          if (global.__failNextAdd) {
            const shouldFail = typeof global.__failNextAdd === 'function'
              ? !!global.__failNextAdd(name, data)
              : true
            if (shouldFail) {
              if (typeof global.__failNextAdd !== 'function') global.__failNextAdd = false
              throw new Error('db write failed (injected)')
            }
          }
          if (data._id !== undefined && rows.some(r => r._id === data._id)) {
            throw new Error('duplicate _id: ' + data._id) // 与真库一致:_id 冲突写入失败
          }
          // 故障注入:一次性模拟 add 已应用但响应丢失,验证调用方必须重读根记录收敛。
          // 只在此处推进 revision,不改变事务快照、乐观冲突、排序或点号路径模型。
          if (global.__failAddAfterApply) {
            global.__failAddAfterApply = false
            rows.push(data)
            dbState.revision++
            throw new Error('db write applied but response failed (injected)')
          }
          rows.push(data)
          dbState.revision++
          return { _id: data._id || 'auto-' + rows.length }
        }
      }
    }
  }
}

module.exports = { fakeDb }
