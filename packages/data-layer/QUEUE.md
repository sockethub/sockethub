# Sockethub Queue System

The queue system is Sockethub's core infrastructure that enables reliable, scalable
communication between web clients and protocol platforms.

## Why a Queue System?

Web applications need to communicate with network protocols (IRC, XMPP, RSS) that:

- Have slow or unreliable connections
- Require persistent state that browsers can't maintain  
- Need to operate across multiple concurrent user sessions

The queue system solves this by:

- **Decoupling** web clients from protocol complexity
- **Ensuring reliability** through message persistence
- **Enabling concurrency** via process isolation
- **Maintaining security** through encrypted message handling

## Architecture Overview

```
┌─────────────────┐    ┌─────────────────┐    ┌─────────────────┐
│   Web Clients   │    │  Sockethub      │    │   Protocol      │
│                 │    │  Queue System   │    │   Platforms     │
│ • Browser Apps  │◄──►│                 │◄──►│                 │
│ • Mobile Apps   │    │ • Job Queues    │    │ • IRC Client    │
│ • Desktop Apps  │    │ • Message       │    │ • XMPP Client   │
│ • APIs          │    │   Routing       │    │ • RSS Parser    │
│                 │    │ • Session Mgmt  │    │ • Metadata      │
└─────────────────┘    └─────────────────┘    └─────────────────┘
```

## Message Flow

### 1. Web Request → Queue

```
Web App → Socket.IO → Sockethub Server → Redis Queue
```

- Client sends ActivityStreams message
- Server validates and queues the request
- Client gets immediate acknowledgment

### 2. Queue → Platform Processing  

```
Redis Queue → Platform Worker → External Protocol → Response
```

- Platform worker picks up job
- Processes protocol-specific logic in isolation
- Connects to external services (IRC, XMPP, etc.)

### 3. Response → Client

```
Platform Result → Queue Event → Sockethub Server → Socket.IO → Web App
```

- Results flow back through the queue
- Real-time updates delivered via Socket.IO
- Clients receive responses and ongoing events

## Key Design Principles

**Process Isolation**: Each protocol runs in its own child process

- Crashed platforms don't affect others
- Memory leaks and resource issues are contained
- Different platforms can use different dependencies

**Session-Based Queues**: Each client gets dedicated queue infrastructure  

- Complete privacy between users
- Natural load distribution
- Session-specific configurations possible

**Message durability**: A job stays in Redis until the server has delivered
its result. The completed job and its completion event are then deleted. If
that delete fails, the job is removed when a later job on the queue
completes and it is more than five minutes old. A failed job stays until a
later job on the queue fails and it is more than five minutes old, or until
the queue is deleted. There is no separate log of payloads.

## Real-World Example

A chat application connecting to both IRC and XMPP:

```
User message → Queue → [IRC Platform] + [XMPP Platform]
                          ↓               ↓
                     IRC Network    XMPP Network
```

**Benefits:**

- Both protocols process concurrently
- Slow IRC doesn't block XMPP messages  
- Platform crashes only affect that protocol
- Independent delivery confirmations

## Operational Characteristics

**Reliability**:

- Other platforms keep running when one worker exits. Waiting callers are
  answered. See
  [Interrupted jobs](../../docs/client-guide.md#interrupted-jobs).
- When a dead worker is replaced, a result already being read from its
  queue is delivered first. The replacement then takes over the same Redis
  queue without pausing or resuming it. Pausing that queue makes the next
  add fail with `queue closed`. See
  [When a worker stops](../../docs/architecture.md#when-a-worker-stops).
- A stalled job may be recovered up to three times. Email and IRC do not
  rerun a job whose worker disappeared.
- The server deletes a worker's queue when it shuts that worker down. A
  server that crashes cannot. Any running server on the same Redis,
  including the restarted one, removes those queues after the dead server's
  alive key expires and the queues have been idle for an hour. See
  [Redis configuration](../../docs/configuration.md#redis-configuration).
- Redis has to be up for a job to be stored or completed. An outage pauses
  processing.

**Scalability**: Natural horizontal scaling:

- Multiple server instances share Redis
- Per-session queue isolation
- No coordination between servers required

**Performance**: Asynchronous design provides:

- Immediate web request responses
- Concurrent protocol processing
- Efficient resource utilization

## Related Documentation

- [Data Layer Package README](README.md) - Package overview and usage
- [Main Sockethub README](../../README.md) - Overall project documentation
- [BullMQ Documentation](https://bullmq.io/) - Underlying queue library
- [ActivityStreams Specification](https://www.w3.org/TR/activitystreams-core/) - Message format standard
