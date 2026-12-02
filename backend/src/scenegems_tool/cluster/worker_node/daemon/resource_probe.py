"""The machine's resources as the worker node reports them: CPUs, memory, free memory, free disk, load and CPU in use.

Read inside the daemon's container from /proc, which shows the host's values. The daemon's
own cgroup limits are deliberately not applied: jobs run in sibling containers outside
that cgroup, so the host is what they share. Free disk is measured on the runtime assets
volume, which lives on Docker's disk like the job containers and images. Where /proc is
missing (a development run on Windows or macOS) psutil is used when it is installed.

CPU in use is the busy share of the machine's CPU time between two readings, from the CPU time
counters (/proc/stat or psutil), so the probe keeps the counters of its previous reading. The
first reading has none and reports no CPU in use.
"""

import os
import shutil
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, Optional, Tuple

from scenegems_tool.cluster.protocol.worker_node_description import WorkerNodeResources

_MIB = 1024 * 1024
# The /proc/stat cpu columns that count CPU time: user, nice, system, idle, iowait, irq, softirq, steal (guest time is in user already)
_COUNTED_COLUMNS = 8
_IDLE_COLUMNS = (3, 4)  # idle and iowait
_NOT_COUNTED_TIMES = ("guest", "guest_nice")  # psutil's names of the guest time counted in user already


@dataclass
class ResourceProbe:
    disk_path: Path  # a folder on the disk the jobs use
    proc_root: Path = field(default=Path("/proc"))
    _previous_times: Optional[Tuple[float, float]] = field(default=None, init=False, repr=False)  # busy and total CPU time at the previous reading

    def read(self) -> WorkerNodeResources:
        cpus = self._cpus()
        memory_mb, free_memory_mb = self._memory_mb()
        return WorkerNodeResources(
            cpus=float(cpus),
            memory_mb=memory_mb,
            free_memory_mb=free_memory_mb,
            free_disk_mb=self._free_disk_mb(),
            load_average=round(self._load() / cpus, 4) if cpus else 0.0,
            cpu_usage=self._cpu_usage(),
        )

    def _cpu_usage(self) -> Optional[float]:
        """The busy share of the CPU time since the previous reading; None at the first reading or when the counters cannot be read or did not move."""
        times = self._cpu_times()
        previous, self._previous_times = self._previous_times, times
        if times is None or previous is None:
            return None
        busy, total = times[0] - previous[0], times[1] - previous[1]
        if total <= 0:
            return None
        return round(min(max(busy / total, 0.0), 1.0), 4)

    def _cpu_times(self) -> Optional[Tuple[float, float]]:
        """Busy and total CPU time of all CPUs since boot, in the counters' own unit."""
        stat = _read(self.proc_root / "stat")
        if stat is not None:
            line = next((line for line in stat.splitlines() if line.startswith("cpu ")), None)
            try:
                columns = [float(value) for value in line.split()[1 : 1 + _COUNTED_COLUMNS]] if line else []
            except ValueError:
                columns = []
            if len(columns) > max(_IDLE_COLUMNS):
                total = sum(columns)
                return total - sum(columns[index] for index in _IDLE_COLUMNS), total
            return None
        psutil = _psutil()
        if psutil is not None:
            times = psutil.cpu_times()._asdict()
            total = sum(value for name, value in times.items() if name not in _NOT_COUNTED_TIMES)
            return total - times.get("idle", 0.0) - times.get("iowait", 0.0), total
        return None

    def _cpus(self) -> int:
        stat = _read(self.proc_root / "stat")
        if stat is not None:
            count = sum(1 for line in stat.splitlines() if line.startswith("cpu") and line[3:4].isdigit())
            if count:
                return count
        return os.cpu_count() or 1

    def _memory_mb(self) -> tuple:
        meminfo = _read(self.proc_root / "meminfo")
        if meminfo is not None:
            values = _meminfo_kib(meminfo)
            total = values.get("MemTotal", 0)
            available = values.get("MemAvailable", values.get("MemFree", 0) + values.get("Buffers", 0) + values.get("Cached", 0))
            return total // 1024, min(available, total) // 1024
        psutil = _psutil()
        if psutil is not None:
            memory = psutil.virtual_memory()
            return memory.total // _MIB, memory.available // _MIB
        return 0, 0

    def _load(self) -> float:
        loadavg = _read(self.proc_root / "loadavg")
        if loadavg is not None:
            try:
                return float(loadavg.split()[0])
            except (IndexError, ValueError):
                return 0.0
        try:
            return os.getloadavg()[0]
        except (AttributeError, OSError):
            return 0.0

    def _free_disk_mb(self) -> int:
        path = Path(self.disk_path)
        while not path.exists() and path != path.parent:
            path = path.parent
        try:
            return shutil.disk_usage(path).free // _MIB
        except OSError:
            return 0


def _meminfo_kib(text: str) -> Dict[str, int]:
    values: Dict[str, int] = {}
    for line in text.splitlines():
        name, _, rest = line.partition(":")
        parts = rest.split()
        if parts and parts[0].isdigit():
            values[name.strip()] = int(parts[0])
    return values


def _read(path: Path) -> Optional[str]:
    try:
        return path.read_text(encoding="ascii", errors="replace")
    except OSError:
        return None


def _psutil():
    try:
        import psutil
    except ImportError:
        return None
    return psutil
