#ifndef ELIZA_VOICE_JNI_BIG_CORE_AFFINITY_H
#define ELIZA_VOICE_JNI_BIG_CORE_AFFINITY_H

#include <algorithm>
#include <cctype>
#include <climits>
#include <cstdio>
#include <cstdlib>
#include <limits>
#include <string>
#include <vector>

#if defined(__linux__)
#include <sched.h>
#include <unistd.h>
#endif

namespace eliza_affinity {

struct CpuFreq {
    int cpu;
    long max_freq_khz;
};

constexpr int kMaxScanCpus = 64;

inline int llm_decode_thread_budget(unsigned int hw_threads) {
    const unsigned int effective = hw_threads == 0 ? 4u : hw_threads;
    const unsigned int capped = effective < 4u ? effective : 4u;
    return static_cast<int>(capped < 1u ? 1u : capped);
}

inline int llm_batch_thread_budget(unsigned int hw_threads) {
    const unsigned int effective = hw_threads == 0 ? 4u : hw_threads;
    const unsigned int capped = effective < 8u ? effective : 8u;
    return static_cast<int>(capped < 1u ? 1u : capped);
}

inline bool env_pin_big_cores_enabled(const char* raw_value) {
    if (raw_value == nullptr || raw_value[0] == '\0') return true;
    std::string value;
    for (const char* p = raw_value; *p != '\0'; ++p) {
        const unsigned char c = static_cast<unsigned char>(*p);
        if (!std::isspace(c)) {
            value.push_back(static_cast<char>(std::tolower(c)));
        }
    }
    if (value.empty()) return true;
    if (value == "0" || value == "false" || value == "no" || value == "off") {
        return false;
    }
    if (value == "1" || value == "true" || value == "yes" || value == "on") {
        return true;
    }
    return true;
}

inline long parse_cpu_freq_khz(const char* text) {
    if (text == nullptr) return 0;
    const char* p = text;
    while (*p != '\0' && std::isspace(static_cast<unsigned char>(*p))) {
        ++p;
    }
    if (*p < '0' || *p > '9') return 0;
    constexpr long kMaxValidKhz = std::numeric_limits<long>::max();
    long value = 0;
    while (*p >= '0' && *p <= '9') {
        const long digit = static_cast<long>(*p - '0');
        if (value > (kMaxValidKhz - digit) / 10) return 0;
        value = value * 10 + digit;
        ++p;
    }
    while (*p != '\0' && std::isspace(static_cast<unsigned char>(*p))) {
        ++p;
    }
    if (*p != '\0') return 0;
    return value > 0 ? value : 0;
}

inline long big_core_threshold_khz(long fastest_khz) {
    if (fastest_khz <= 0) return 0;
    return (fastest_khz / 5) * 4 + ((fastest_khz % 5) * 4 + 4) / 5;
}

inline std::vector<int> select_big_cpus(const std::vector<CpuFreq>& topology, int min_threads) {
    if (min_threads <= 0) return {};
    std::vector<CpuFreq> valid;
    valid.reserve(topology.size());
    for (const auto& entry : topology) {
        if (entry.cpu < 0 || entry.max_freq_khz <= 0) continue;
        valid.push_back(entry);
    }
    if (valid.empty()) return {};
    std::sort(valid.begin(), valid.end(), [](const CpuFreq& a, const CpuFreq& b) {
        if (a.cpu != b.cpu) return a.cpu < b.cpu;
        return a.max_freq_khz > b.max_freq_khz;
    });
    std::vector<CpuFreq> unique;
    unique.reserve(valid.size());
    for (const auto& entry : valid) {
        if (unique.empty() || unique.back().cpu != entry.cpu) {
            unique.push_back(entry);
        }
    }
    long fastest = 0;
    for (const auto& entry : unique) {
        if (entry.max_freq_khz > fastest) fastest = entry.max_freq_khz;
    }
    const long threshold = big_core_threshold_khz(fastest);
    std::vector<int> selected;
    selected.reserve(unique.size());
    for (const auto& entry : unique) {
        if (entry.max_freq_khz >= threshold) {
            selected.push_back(entry.cpu);
        }
    }
    if (selected.empty() || selected.size() == unique.size() ||
        static_cast<int>(selected.size()) < min_threads) {
        return {};
    }
    return selected;
}

inline std::vector<int> filter_allowed_big_cpus(
    const std::vector<int>& big_cpus,
    const std::vector<int>& allowed_cpus,
    int min_threads) {
    if (min_threads <= 0 || big_cpus.empty() || allowed_cpus.empty()) return {};
    std::vector<int> allowed;
    allowed.reserve(allowed_cpus.size());
    for (int cpu : allowed_cpus) {
        if (cpu >= 0) allowed.push_back(cpu);
    }
    std::sort(allowed.begin(), allowed.end());
    allowed.erase(std::unique(allowed.begin(), allowed.end()), allowed.end());
    if (allowed.empty()) return {};

    std::vector<int> effective;
    effective.reserve(big_cpus.size());
    for (int cpu : big_cpus) {
        if (cpu >= 0 && std::binary_search(allowed.begin(), allowed.end(), cpu)) {
            effective.push_back(cpu);
        }
    }
    std::sort(effective.begin(), effective.end());
    effective.erase(std::unique(effective.begin(), effective.end()), effective.end());

    if (static_cast<int>(effective.size()) < min_threads ||
        effective.size() == allowed.size()) {
        return {};
    }
    return effective;
}

inline std::vector<CpuFreq> read_sysfs_cpu_freqs(
    const char* sysfs_cpu_root = "/sys/devices/system/cpu") {
    std::vector<CpuFreq> out;
    if (sysfs_cpu_root == nullptr || sysfs_cpu_root[0] == '\0') return out;
    const std::string root(sysfs_cpu_root);
    for (int cpu = 0; cpu < kMaxScanCpus; ++cpu) {
        const std::string path =
            root + "/cpu" + std::to_string(cpu) + "/cpufreq/cpuinfo_max_freq";
        FILE* fp = std::fopen(path.c_str(), "r");
        if (!fp) continue;
        char buf[64] = {0};
        const char* line = std::fgets(buf, sizeof(buf), fp);
        std::fclose(fp);
        if (!line) continue;
        const long khz = parse_cpu_freq_khz(buf);
        if (khz > 0) {
            out.push_back(CpuFreq{cpu, khz});
        }
    }
    return out;
}

template <typename Ops>
class BasicBigCoreAffinityScope {
public:
    BasicBigCoreAffinityScope(
        const std::vector<CpuFreq>& topology,
        int min_threads,
        bool enabled,
        Ops ops)
        : ops_(ops) {
        if (!enabled || min_threads <= 0) return;
        const std::vector<int> big = select_big_cpus(topology, min_threads);
        if (big.empty()) return;
        std::vector<int> allowed;
        if (!ops_.get_allowed(allowed)) return;
        const std::vector<int> target = filter_allowed_big_cpus(big, allowed, min_threads);
        if (target.empty()) return;
        if (ops_.set_allowed(target)) {
            saved_allowed_ = std::move(allowed);
            active_ = true;
        }
    }

    ~BasicBigCoreAffinityScope() {
        if (!active_) return;
        const int configured = ops_.configured_cpus();
        if (configured > 0) {
            std::vector<int> all;
            all.reserve(static_cast<size_t>(configured));
            for (int c = 0; c < configured; ++c) {
                all.push_back(c);
            }
            if (ops_.set_allowed(all)) return;
        }
        if (!saved_allowed_.empty()) {
            ops_.set_allowed(saved_allowed_);
        }
    }

    BasicBigCoreAffinityScope(const BasicBigCoreAffinityScope&) = delete;
    BasicBigCoreAffinityScope& operator=(const BasicBigCoreAffinityScope&) = delete;

    bool active() const { return active_; }

private:
    Ops ops_;
    std::vector<int> saved_allowed_;
    bool active_ = false;
};

#if defined(__linux__)

struct LinuxAffinityOps {
    bool get_allowed(std::vector<int>& out) const {
        cpu_set_t set;
        CPU_ZERO(&set);
        if (sched_getaffinity(0, sizeof(set), &set) != 0) return false;
        out.clear();
        for (int c = 0; c < CPU_SETSIZE; ++c) {
            if (CPU_ISSET(c, &set)) out.push_back(c);
        }
        return !out.empty();
    }

    bool set_allowed(const std::vector<int>& cpus) const {
        cpu_set_t set;
        CPU_ZERO(&set);
        int count = 0;
        for (int c : cpus) {
            if (c >= 0 && c < CPU_SETSIZE) {
                CPU_SET(c, &set);
                ++count;
            }
        }
        if (count == 0) return false;
        return sched_setaffinity(0, sizeof(set), &set) == 0;
    }

    int configured_cpus() const {
        const long n = sysconf(_SC_NPROCESSORS_CONF);
        if (n <= 0) return 0;
        return n > static_cast<long>(CPU_SETSIZE) ? CPU_SETSIZE : static_cast<int>(n);
    }
};

inline const std::vector<CpuFreq>& cached_sysfs_cpu_freqs() {
    static const std::vector<CpuFreq> topology = read_sysfs_cpu_freqs();
    return topology;
}

class BigCoreAffinityScope {
public:
    explicit BigCoreAffinityScope(int min_threads)
        : scope_(
              cached_sysfs_cpu_freqs(),
              min_threads,
              env_pin_big_cores_enabled(std::getenv("ELIZA_LLM_PIN_BIG_CORES")),
              LinuxAffinityOps{}) {}

    BigCoreAffinityScope(const BigCoreAffinityScope&) = delete;
    BigCoreAffinityScope& operator=(const BigCoreAffinityScope&) = delete;

    bool active() const { return scope_.active(); }

private:
    BasicBigCoreAffinityScope<LinuxAffinityOps> scope_;
};

#else

class BigCoreAffinityScope {
public:
    explicit BigCoreAffinityScope(int) {}
    BigCoreAffinityScope(const BigCoreAffinityScope&) = delete;
    BigCoreAffinityScope& operator=(const BigCoreAffinityScope&) = delete;
    bool active() const { return false; }
};

#endif

}  // namespace eliza_affinity

#endif  // ELIZA_VOICE_JNI_BIG_CORE_AFFINITY_H
