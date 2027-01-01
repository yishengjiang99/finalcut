---
title: Kernel Lens streams five live Linux experiments in the browser
description: "Kernel Lens in Linux RAG streams five small Linux experiments from the server to your browser, with pause, scrubbing, a recorded replay and man page links."
date: 2027-01-01
publish: true
product: grepawk
keyword: Kernel Lens
tags: [linux, kernel, rag]
hero: memory.jpg
heroAlt: "Kernel Lens memory view paused on a 256-page residency grid, with page 40 selected and the operation panel showing one-byte stores to 16 pages"
ogImage: og.jpg
image_alt: "Share card titled Kernel Lens: five live Linux experiments, above the Kernel Lens memory view with its page residency grid, operation panel and timeline"
properNouns: [Kernel, Lens, Linux, RAG, CPU, TCP, CPUs]
---
[Kernel Lens](https://grepawk.com/rag/lens) is a page in [Linux RAG](https://grepawk.com/rag/) that shows five small Linux experiments running on the server. The browser receives a new sample about every 650 ms over server-sent events, draws each experiment, and keeps the last 96 samples so you can pause and step back through them. Each view explains the operation it just ran and links to the man pages and Linux 6.12 source that describe it.

![Kernel Lens memory view paused on a 256-page residency grid, with page 40 selected and the operation panel showing one-byte stores to 16 pages](memory.jpg)

## How Kernel Lens streams the experiments

One sampler on the Linux server runs all five experiments and produces one frame per tick. Every viewer shares that sampler, so everyone watching sees the same run. The page labels this "Shared Linux session". The five experiments advance independently of each other, and each frame carries one sample from each: memory, scheduler, pipe, file and TCP.

The browser keeps the most recent 96 frames. While the stream plays, the display follows the newest frame. Pausing freezes the frames you have, and the live window keeps moving behind them. You can then drag the timeline, use the previous and next buttons, or press the arrow keys to move one sample at a time. A "Go live" button returns to the newest frame. Space toggles pause.

Under the timeline, "Lab activity" shows four sparklines: resident pages, worker elapsed time, unread pipe bytes and queued TCP bytes. Clicking one switches to that experiment.

If the live stream is disabled, unsupported, busy or stalls for 5.5 seconds, the page loads a recorded run of 25 frames instead. The header then reads "Recorded Linux session" and the status reads "Replay". A "Replay" button in the header switches to the recording on purpose, and "View a recorded example" jumps to a chosen moment in it and pauses there.

## Memory: pages mapped, touched and released

The memory experiment creates a private anonymous mapping of 256 pages, 4 KiB each. It starts by showing which pages are resident before any write. Then it writes one byte to 16 pages per sample, in an order that spreads neighboring touches across the grid, until all 256 pages have been written once. It rewrites the first 64 of those pages over two samples, discards 64 pages at a time with `MADV_DONTNEED`, writes 32 pages per sample back in, and finally clears the whole mapping.

Residency comes from `mincore`. The minor fault count is the change in the sampler thread's own minor faults across the operation. In the recorded run, each first-pass write to 16 pages adds 16 minor faults, and each rewrite of 64 pages already in RAM adds none. The grid colors each cell as not resident, resident, newly resident, rewritten or released.

Selecting a cell pauses the stream and inspects that page. In the screenshot above, page 40 is selected, and the line under the grid shows its offset, 163,840 bytes, and that it is not resident. The arrow keys move the selection. The view links to `mincore(2)`, `mmap(2)`, `madvise(2)` and `mm/mincore.c` in Linux 6.12.

## CPU scheduler: one worker, one CPU, separate CPUs

The scheduler experiment runs short checksum workloads in three phases. First one worker runs alone. Then two workers are pinned to the same logical CPU with `sched_setaffinity`. Then, when a second CPU is available, each worker is pinned to its own. Each worker computes CRC32 over 512 KiB blocks until it has used about 7 ms of thread CPU time, and records when each block finished.

![Kernel Lens CPU scheduler view with two workers pinned to CPU A, showing alternating clusters of completed checksums and 15.45 ms elapsed](cpu-scheduler.jpg)

Each mark on a lane is one completed checksum. In the screenshot, both workers share CPU A, and the marks come in alternating clusters as Linux shares the CPU between them. That sample took 15.45 ms, with 14.97 ms of worker CPU time in total. The panel also shows each worker's queued time, taken from the worker thread's own `schedstat`. The CPU labels are relative, so CPU A and CPU B do not reveal host CPU numbers. Gaps between marks can come from waiting, preemption or interpreter overhead, and they do not identify individual scheduler switches.

In the recorded run, the single worker finishes in 7.0 to 8.1 ms, two workers on one CPU take 14.6 to 17.5 ms, and two workers on separate CPUs take 8.1 to 14.4 ms.

## Pipes and epoll: level-triggered and edge-triggered

The pipe experiment creates one nonblocking pipe and registers its read end with two epoll instances, one level-triggered and one edge-triggered. Each sample does one operation: a write, a read, a read that returns `EAGAIN`, or a plain poll. Right after the operation, each observer calls epoll wait once with a zero timeout. Unread bytes come from `FIONREAD`.

![Kernel Lens pipes and epoll view paused on the recorded example, with 1,024 bytes unread, the level-triggered observer showing 1 event and the edge-triggered observer showing 0 events](pipes-epoll.jpg)

"View a recorded example" on this tab pauses at sample 3 of the recording. A read of 1,024 bytes has just removed 1,024 bytes, and 1,024 bytes are still unread. The level-triggered observer reports 1 event, and the edge-triggered observer reports 0 events, because it already delivered its event and nothing new has arrived since. Stepping forward twice reaches a one-byte write. The pipe then holds 1,025 bytes, and both observers report 1 event, because the write is a new edge. The pipe capacity shown is 65,536 bytes.

## Files: shared and independent offsets

The files experiment opens a 12-byte file containing "LINUX KERNEL" as descriptor A, duplicates it as B with `dup`, and opens the same file again as C. It reads 3 bytes at a time through A, B and C, seeks B back to the start, unlinks the file, keeps reading through the open descriptors, and closes them one by one.

![Kernel Lens file descriptors view just after opening demo, with descriptor A at offset 0 B and one hard link](files.jpg)

A and B share one open file description, so a read through either one moves both, and seeking B also rewinds A. C has its own offset. In the recording, after A reads "LIN" and B reads "UX ", both sit at 6 bytes, while C still sits at 0 until it reads "LIN" itself. After `unlink`, the link count drops to 0 and the path is gone, but the open descriptors still read the file.

## TCP sockets: half-close and reply

The TCP experiment connects a client and a server over loopback. The client sends 2,048 bytes, the server peeks at 512 bytes without consuming them, reads 1,024, receives another 2,048 and drains the queue. The client then calls `shutdown(SHUT_WR)`. The server reads end of input, replies with 1,024 bytes on the same connection, and the client reads that reply in two parts. Finally the server shuts down its own write side.

![Kernel Lens TCP sockets view after the client closed its write side, with the client in FIN_WAIT_1 and the server in CLOSE_WAIT](tcp.jpg)

Each side shows its TCP state from `TCP_INFO` and the bytes waiting in its receive queue. In the screenshot, the client has just closed its write side: the client is in FIN_WAIT_1 and the server is in CLOSE_WAIT. The next samples show the server replying after that half-close, which is the point of the view.

## Ask Linux RAG from a view

"Ask Linux RAG" opens the chat with a draft question for the current view. For memory, the draft is "How does Linux handle the first write to a private anonymous mmap? Explain mincore and MADV_DONTNEED." The question is only placed in the input box. Nothing is sent until you press Send, so you can edit it first.

## How the lab is limited

The lab runs unprivileged and accepts no paths, commands, process IDs or workload parameters. It uses a private temporary directory and loopback sockets. One address can hold at most 4 streams, and up to 24 viewers share the sampler. Each stream ends after 10 minutes, and the browser reconnects. When the last viewer disconnects, the sampler stops and removes its temporary files.

## Linux RAG around Kernel Lens

Linux RAG answers Linux questions with citations, as described in [the first Linux RAG post](https://grepawk.com/blog/linux-rag). The chat keeps conversation memory: follow-up questions are rewritten using a summary and recent turns, and older turns are merged into a rolling summary. For admin questions, [live server data](https://grepawk.com/blog/linux-rag-live-server-data) can be joined by output from allowlisted read-only commands, cited as `cmd` sources. Those command sources are admin only. Kernel Lens itself needs no login and does not call the model.

## Try it

Open [Kernel Lens](https://grepawk.com/rag/lens), or use the Kernel Lens link on the [Linux RAG](https://grepawk.com/rag/) chat page. The source is at [yishengjiang99/linux-rag](https://github.com/yishengjiang99/linux-rag).
