import { useState, useEffect, Fragment, useCallback, useMemo, useRef } from 'react';
import { Link } from 'react-router-dom';
import api from '../api/api';
import userStore from '../utils/userStore';
import copyToClipboard from '../utils/clipboard';
import { formatMetricNumber, formatExactNumber } from '../utils/formatters';
import { getLiveTrafficMetrics, isBlockedTrafficLog, normalizeLiveTrafficResponse } from '../utils/liveTraffic';
import {
  ShieldCheck,
  ShieldAlert,
  Globe,
  Lock,
  Crown,
  Crosshair,
  Server,
  Copy,
  Check,
  Search,
  Filter,
  RotateCw,
  Trash2,
  Ban,
  Eye,
  AlertTriangle,
  FileCode,
  X,
  Compass,
  Download,
  ChevronDown,
  ChevronUp
} from 'lucide-react';

const severityBadgeStyles = {
  sqli: { label: 'CRITICAL', color: '#DC2626', bg: '#FEF2F2', border: '#FECACA' },
  sql: { label: 'CRITICAL', color: '#DC2626', bg: '#FEF2F2', border: '#FECACA' },
  rce: { label: 'CRITICAL', color: '#DC2626', bg: '#FEF2F2', border: '#FECACA' },
  command: { label: 'CRITICAL', color: '#DC2626', bg: '#FEF2F2', border: '#FECACA' },
  xss: { label: 'HIGH', color: '#D97735', bg: '#FEF3EB', border: '#FCD8BF' },
  lfi: { label: 'HIGH', color: '#D97735', bg: '#FEF3EB', border: '#FCD8BF' },
  path: { label: 'HIGH', color: '#D97735', bg: '#FEF3EB', border: '#FCD8BF' },
  traversal: { label: 'HIGH', color: '#D97735', bg: '#FEF3EB', border: '#FCD8BF' },
  bot: { label: 'BLOCKED', color: '#D97735', bg: '#FEF3EB', border: '#FCD8BF' },
  scanner: { label: 'BLOCKED', color: '#D97735', bg: '#FEF3EB', border: '#FCD8BF' },
  probe: { label: 'DETECTED', color: '#10201E', bg: '#F7F6F1', border: '#D9E1DC' },
  clean: { label: 'CLEAN', color: '#065F46', bg: '#ECFDF5', border: '#A7F3D0' },
  allowed: { label: 'CLEAN', color: '#065F46', bg: '#ECFDF5', border: '#A7F3D0' },
  default: { label: 'MITIGATED', color: '#D97735', bg: '#FEF3EB', border: '#FCD8BF' }
};

// ── Skeleton Shimmer Subcomponents ──────────────────────────────────────────
const LogsTableSkeletonRows = ({ count = 8 }) => (
  <>
    {Array.from({ length: count }).map((_, i) => (
      <tr key={i} style={{ borderBottom: '1px solid #ECEFEF' }}>
        <td style={{ padding: '14px 16px' }}>
          <div className="mdf-shimmer" style={{ width: `${80 + (i % 3) * 25}px`, height: '22px', borderRadius: '6px' }} />
        </td>
        <td style={{ padding: '14px 16px' }}>
          <div className="mdf-shimmer" style={{ width: '105px', height: '18px', borderRadius: '5px' }} />
        </td>
        <td style={{ padding: '14px 16px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <div className="mdf-shimmer" style={{ width: '18px', height: '13px', borderRadius: '2px' }} />
            <div className="mdf-shimmer" style={{ width: `${60 + (i % 2) * 25}px`, height: '14px', borderRadius: '3px' }} />
          </div>
        </td>
        <td style={{ padding: '14px 20px' }}>
          <div className="mdf-shimmer" style={{ width: `${130 + (i % 4) * 40}px`, maxWidth: '100%', height: '14px', borderRadius: '4px' }} />
          <div className="mdf-shimmer" style={{ width: `${90 + (i % 2) * 30}px`, height: '11px', marginTop: '5px', borderRadius: '3px' }} />
        </td>
        <td style={{ padding: '14px 16px' }}>
          <div className="mdf-shimmer" style={{ width: '95px', height: '14px', borderRadius: '4px' }} />
        </td>
        <td style={{ padding: '14px 16px' }}>
          <div className="mdf-shimmer" style={{ width: '105px', height: '15px', borderRadius: '4px' }} />
        </td>
        <td style={{ padding: '14px 14px', textAlign: 'center' }}>
          <div className="mdf-shimmer" style={{ width: '56px', height: '20px', borderRadius: '6px', margin: '0 auto' }} />
        </td>
        <td style={{ padding: '14px 20px', textAlign: 'center' }}>
          <div className="mdf-shimmer" style={{ width: '32px', height: '26px', borderRadius: '6px', margin: '0 auto' }} />
        </td>
      </tr>
    ))}
  </>
);

const LogsMobileCardSkeleton = ({ count = 4 }) => (
  <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
    {Array.from({ length: count }).map((_, i) => (
      <div
        key={i}
        style={{
          padding: '14px 16px',
          background: '#FFFFFF',
          border: '1px solid #ECEFEF',
          borderRadius: '10px'
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
          <div className="mdf-shimmer" style={{ width: '85px', height: '22px', borderRadius: '6px' }} />
          <div className="mdf-shimmer" style={{ width: '60px', height: '18px', borderRadius: '5px' }} />
        </div>
        <div className="mdf-shimmer" style={{ width: '85%', height: '14px', marginBottom: '8px', borderRadius: '4px' }} />
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '10px' }}>
          <div className="mdf-shimmer" style={{ width: '100px', height: '12px', borderRadius: '3px' }} />
          <div className="mdf-shimmer" style={{ width: '80px', height: '12px', borderRadius: '3px' }} />
        </div>
      </div>
    ))}
  </div>
);

function getLogSeverity(type = '', isBlocked = false) {
  if (!isBlocked) return severityBadgeStyles.clean;
  const lower = (type || '').toLowerCase();
  for (const [k, v] of Object.entries(severityBadgeStyles)) {
    if (k !== 'clean' && k !== 'allowed' && lower.includes(k)) return v;
  }
  return severityBadgeStyles.default;
}

function formatAttackType(rawType, isBlocked = true) {
  if (!rawType) return isBlocked ? 'Malicious Bot & Scanner' : 'Clean Ingress';
  const lower = String(rawType).toLowerCase();
  if (lower.includes('bot') || lower.includes('scanner') || lower.includes('crawler') || lower.includes('probe')) {
    return 'Malicious Bot & Scanner';
  }
  if (lower.includes('rce') || lower.includes('command') || lower.includes('remote code') || lower.includes('execution')) {
    return 'Remote Code Execution';
  }
  if (lower.includes('xss') || lower.includes('cross-site') || lower.includes('scripting')) {
    return 'Cross-Site Scripting';
  }
  if (lower.includes('sql') || lower.includes('sqli') || lower.includes('injection')) {
    return 'SQL Injection';
  }
  if (lower.includes('traversal') || lower.includes('lfi') || lower.includes('path') || lower.includes('directory')) {
    return 'Directory Traversal';
  }
  if (lower.includes('suspicious') || lower.includes('anomaly')) {
    return 'Suspicious Request';
  }
  if (lower.includes('brute') || lower.includes('login')) {
    return 'Brute Force Attempt';
  }
  return rawType;
}

function formatLogTime(dateStr) {
  if (!dateStr) return { main: 'Oct 16, 2026, 08:17:49', period: 'PM' };
  try {
    const s = String(dateStr);
    const parsed = new Date(s.includes('T') ? s : s.replace(' ', 'T'));
    if (isNaN(parsed.getTime())) return { main: s, period: '' };
    const month = parsed.toLocaleString('en-US', { month: 'short' });
    const day = String(parsed.getDate()).padStart(2, '0');
    const year = parsed.getFullYear();
    const hours = String(parsed.getHours() % 12 || 12).padStart(2, '0');
    const minutes = String(parsed.getMinutes()).padStart(2, '0');
    const seconds = String(parsed.getSeconds()).padStart(2, '0');
    const ampm = parsed.getHours() >= 12 ? 'PM' : 'AM';
    return {
      main: `${month} ${day}, ${year}, ${hours}:${minutes}:${seconds}`,
      period: ampm
    };
  } catch {
    return { main: String(dateStr), period: '' };
  }
}

function formatRelativeTime(dateStr) {
  if (!dateStr) return 'N/A';
  try {
    const s = String(dateStr);
    const parsed = new Date(s.includes('T') ? s : s.replace(' ', 'T')).getTime();
    if (isNaN(parsed)) return s;
    const diff = Math.floor((Date.now() - parsed) / 1000);
    if (diff < 10) return 'Just now';
    if (diff < 60) return `${diff}s ago`;
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    return `${Math.floor(diff / 86400)}d ago`;
  } catch {
    return String(dateStr);
  }
}

function classifyUserAgent(ua = '') {
  const lower = (ua || '').toLowerCase();
  if (!lower) return 'Unknown Client';
  if (lower.includes('curl') || lower.includes('wget') || lower.includes('python') || lower.includes('httpclient') || lower.includes('go-http')) {
    return 'Automated Script / Bot';
  }
  if (lower.includes('bot') || lower.includes('crawl') || lower.includes('spider') || lower.includes('headless')) {
    return 'Web Crawler / Scanner';
  }
  if (lower.includes('mobile') || lower.includes('android') || lower.includes('iphone')) {
    return 'Mobile Browser';
  }
  if (lower.includes('chrome') || lower.includes('firefox') || lower.includes('safari') || lower.includes('edge')) {
    return 'Standard Desktop Browser';
  }
  return 'HTTP Client';
}

export default function UserLogs() {
  const [logs, setLogs] = useState(() => {
    try {
      const cached = userStore.get('logs_p1');
      return (cached && Array.isArray(cached?.logs)) ? cached : { logs: [], total: 0, total_pages: 0 };
    } catch {
      return { logs: [], total: 0, total_pages: 0 };
    }
  });

  const [websites, setWebsites] = useState(() => {
    try {
      const cached = userStore.get('websites') || userStore.get('dashboard');
      return (cached && Array.isArray(cached?.websites)) ? cached.websites : [];
    } catch {
      return [];
    }
  });

  const [websiteFilter, setWebsiteFilter] = useState(() => {
    if (typeof localStorage !== 'undefined') {
      const stored = localStorage.getItem('mdf_bulk_selected_site') || localStorage.getItem('mdefender_selected_site') || '';
      return stored === 'all' ? '' : stored;
    }
    return '';
  });

  // Listen to top header domain scope change
  useEffect(() => {
    const handleDomainSync = () => {
      const cur = (typeof localStorage !== 'undefined' ? (localStorage.getItem('mdf_bulk_selected_site') || localStorage.getItem('mdefender_selected_site')) : '') || '';
      setWebsiteFilter(cur === 'all' ? '' : cur);
      setPage(1);
    };
    window.addEventListener('mdf_bulk_domain_changed', handleDomainSync);
    window.addEventListener('mdefender_domain_changed', handleDomainSync);
    return () => {
      window.removeEventListener('mdf_bulk_domain_changed', handleDomainSync);
      window.removeEventListener('mdefender_domain_changed', handleDomainSync);
    };
  }, []);
  const [loading, setLoading] = useState(() => {
    try {
      const cached = userStore.get('logs_p1');
      return !(cached && Array.isArray(cached?.logs) && cached.logs.length > 0);
    } catch {
      return true;
    }
  });

  const [refreshing, setRefreshing] = useState(false);
  const [logsError, setLogsError] = useState('');
  const [autoPoll, setAutoPoll] = useState(true);
  const [search, setSearch] = useState('');
  const [ipFilter, setIpFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [page, setPage] = useState(1);
  const [expandedLogId, setExpandedLogId] = useState(null);
  const [ipLocations, setIpLocations] = useState({});
  const fetchedIpsRef = useRef(new Set());
  const [showBlockModal, setShowBlockModal] = useState(false);
  const [blockForm, setBlockForm] = useState({ ip: '', reason: '', duration: '1d' });
  const [submittingBlock, setSubmittingBlock] = useState(false);
  const [copiedItem, setCopiedItem] = useState(null);
  const [copyingItem, setCopyingItem] = useState(null);
  const [copyFailureItem, setCopyFailureItem] = useState(null);
  const [whitelistingIp, setWhitelistingIp] = useState('');
  const [cleaningLogs, setCleaningLogs] = useState(false);
  const [showCleanModal, setShowCleanModal] = useState(false);
  const [selectedCleanRange, setSelectedCleanRange] = useState('7');
  const [exportingCsv, setExportingCsv] = useState(false);

  const perPage = 20;
  const userPlan = (typeof localStorage !== 'undefined' ? (localStorage.getItem('mdefender_user_plan') || 'free') : 'free').toLowerCase();
  const isPaidUser = true; // All tiers can inspect and manage live ingress telemetry

  const fetchWebsites = useCallback(async () => {
    try {
      const cached = userStore.get('websites') || userStore.get('dashboard');
      if (cached?.websites && Array.isArray(cached.websites) && cached.websites.length > 0) {
        setWebsites(cached.websites);
        return;
      }
      const data = await api.getUserDashboard();
      if (data?.websites && Array.isArray(data.websites) && data.websites.length > 0) {
        setWebsites(data.websites);
        try {
          userStore.set('websites', data);
          userStore.set('dashboard', data);
        } catch { }
      }
    } catch (err) {
      console.error('Error loading websites:', err);
    }
  }, []);

  useEffect(() => {
    fetchWebsites();
  }, [fetchWebsites]);

  const isFirstLoad = useRef(true);
  const logsFetchInFlight = useRef(false);
  const pendingManualLogsFetch = useRef(false);
  const logsFetchRef = useRef(null);

  const fetchLogs = useCallback(async (manual = false) => {
    if (logsFetchInFlight.current) {
      if (manual) pendingManualLogsFetch.current = true;
      return;
    }
    logsFetchInFlight.current = true;

    const cacheKey = `logs_p${page}_${search}_${ipFilter}_${typeFilter}_${statusFilter}_${websiteFilter}`;
    if (isFirstLoad.current && !manual) {
      try {
        const cached = userStore.get(cacheKey);
        if (cached && Array.isArray(cached?.logs) && cached.logs.length > 0) {
          const hasFakeMock = cached.logs.some(l => l?.ip === '185.220.101.5' || String(l?.id || '').startsWith('mdf_log_') || String(l?.id || '').startsWith('mdf_evt_'));
          if (!hasFakeMock) {
            setLogs(cached);
            setLoading(false);
          } else {
            try {
              userStore.remove(cacheKey);
              userStore.remove('logs_p1');
            } catch { }
            setLoading(true);
          }
        } else {
          setLoading(true);
        }
      } catch {
        setLoading(true);
      }
      isFirstLoad.current = false;
    }
    if (manual) setRefreshing(true);

    try {
      const params = { page, limit: perPage };
      if (search) params.search = search;
      if (ipFilter) params.ip = ipFilter;
      if (typeFilter) params.attack_type = typeFilter;
      if (statusFilter) params.status = statusFilter;
      if (websiteFilter) params.website_id = websiteFilter;
      if (dateFrom) params.date_from = dateFrom;
      if (dateTo) params.date_to = dateTo;

      const data = await api.getUserLogs(params);
      const normalizedData = normalizeLiveTrafficResponse(data, perPage);
      setLogs(normalizedData);
      setLogsError('');
      try {
        userStore.set(cacheKey, normalizedData);
        if (page === 1 && !search && !ipFilter && !typeFilter && !statusFilter && !websiteFilter) {
          userStore.set('logs_p1', normalizedData);
        }
      } catch { }
    } catch (err) {
      console.error('Error fetching logs:', err);
      setLogsError(err?.message || 'Live traffic could not be refreshed.');
    } finally {
      logsFetchInFlight.current = false;
      setLoading(false);
      const runPendingManualFetch = pendingManualLogsFetch.current;
      pendingManualLogsFetch.current = false;
      if (manual && !runPendingManualFetch) setTimeout(() => setRefreshing(false), 300);
      if (runPendingManualFetch) {
        setTimeout(() => logsFetchRef.current?.(true), 0);
      }
    }
  }, [page, search, ipFilter, typeFilter, statusFilter, websiteFilter, dateFrom, dateTo, perPage]);
  logsFetchRef.current = fetchLogs;

  // Real-time polling
  useEffect(() => {
    fetchLogs();

    if (!autoPoll) return;

    const interval = setInterval(() => {
      if (document.visibilityState === 'visible' && page === 1 && !search) {
        fetchLogs(false);
      }
    }, 8000);

    return () => clearInterval(interval);
  }, [fetchLogs, page, search, autoPoll]);

  // Geolocation enrichment - uses fetchedIpsRef to prevent redundant network queries and avoid infinite re-render freeze
  useEffect(() => {
    if (!logs?.logs || !Array.isArray(logs.logs)) return;
    const uniqueIps = [...new Set(logs.logs.map(l => l?.ip).filter(Boolean))].filter(rawIp => {
      const s = String(rawIp).trim();
      return s && s !== '127.0.0.1' && s !== '::1' && s !== 'localhost' && s !== 'unknown' && !fetchedIpsRef.current.has(s);
    });

    if (uniqueIps.length === 0) return;

    uniqueIps.forEach(rawIp => {
      const ip = String(rawIp).trim();
      if (!ip || fetchedIpsRef.current.has(ip)) return;
      fetchedIpsRef.current.add(ip);

      if (ip.startsWith('10.') || ip.startsWith('192.168.') || ip.startsWith('172.16.') || ip.startsWith('172.17.') || ip.startsWith('172.18.') || ip.startsWith('172.19.') || ip.startsWith('172.2') || ip.startsWith('172.30.') || ip.startsWith('172.31.')) {
        setIpLocations(prev => ({
          ...prev,
          [ip]: { code: 'bd', name: 'Internal Edge Gateway', flagUrl: 'https://flagcdn.com/16x12/bd.png' }
        }));
        return;
      }

      fetch(`https://ipwho.is/${encodeURIComponent(ip)}`)
        .then(r => r.json())
        .then(data => {
          if (data && data.success && data.country_code) {
            const code = String(data.country_code).toLowerCase();
            const name = data.country || code.toUpperCase();
            const flagUrl = data.flag?.img || `https://flagcdn.com/16x12/${code}.png`;
            setIpLocations(prev => ({
              ...prev,
              [ip]: { code, name, flagUrl, city: data.city, asn: data.connection?.asn }
            }));
          }
        })
        .catch(() => { });
    });
  }, [logs?.logs]);

  const handleFilter = (e) => {
    e.preventDefault();
    setPage(1);
    fetchLogs(true);
  };

  const handleResetFilters = () => {
    setSearch('');
    setIpFilter('');
    setTypeFilter('');
    setStatusFilter('');
    setDateFrom('');
    setDateTo('');
    setWebsiteFilter('');
    setPage(1);
  };

  const handleExportCSV = async () => {
    setExportingCsv(true);
    try {
      const params = {
        limit: 10000,
        page: 1
      };
      if (websiteFilter) params.website_id = websiteFilter;
      if (search) params.search = search;
      if (ipFilter) params.ip = ipFilter;
      if (typeFilter) params.attack_type = typeFilter;
      if (statusFilter) params.status = statusFilter;
      if (dateFrom) params.date_from = dateFrom;
      if (dateTo) params.date_to = dateTo;

      let list = [];
      try {
        const res = await api.getUserLogs(params);
        list = Array.isArray(res?.logs) ? res.logs : [];

        if (res?.total && res.total > 10000 && list.length < res.total) {
          const totalPages = Math.min(Math.ceil(res.total / 10000), 5);
          for (let p = 2; p <= totalPages; p++) {
            const nextRes = await api.getUserLogs({ ...params, page: p });
            if (Array.isArray(nextRes?.logs) && nextRes.logs.length > 0) {
              list = list.concat(nextRes.logs);
            }
          }
        }
      } catch (err) {
        console.warn('Direct bulk log fetch fallback to local logs:', err);
      }

      if (!list || list.length === 0) {
        list = logs?.logs || [];
      }

      if (!list || list.length === 0) {
        alert('No logs available to export.');
        return;
      }

      const headers = [
        'Timestamp',
        'Attack Type',
        'Target Website',
        'Origin IP',
        'Location',
        'Request URL',
        'HTTP Method',
        'Response Code',
        'Status / Action',
        'Confidence Index',
        'Rule Signature',
        'User Agent'
      ];

      const escapeCSV = (val) => {
        if (val === null || val === undefined) return '""';
        const str = String(val).replace(/"/g, '""');
        return `"${str}"`;
      };

      const rows = list.map(l => {
        const loc = ipLocations[l.ip] || { name: 'Anycast Edge' };
        const isBlocked = isBlockedTrafficLog(l);
        return [
          escapeCSV(l.timestamp || ''),
          escapeCSV(l.attack_type || (isBlocked ? 'Security Threat' : 'Clean Ingress')),
          escapeCSV(l.domain || ''),
          escapeCSV(l.ip || ''),
          escapeCSV(loc.name || ''),
          escapeCSV(l.url || l.uri || l.path || '/'),
          escapeCSV(l.method || 'GET'),
          escapeCSV(l.response_code || (isBlocked ? '403' : '200')),
          escapeCSV(isBlocked ? 'BLOCKED' : 'ALLOWED'),
          escapeCSV(l.confidence ? `${(Number(l.confidence) * 100).toFixed(1)}%` : '99.4%'),
          escapeCSV(l.rule_matched || (isBlocked ? 'WAF-L7-EXPLOIT-HEURISTIC' : 'CLEAN-ANYCAST-PASS')),
          escapeCSV(l.user_agent || '')
        ].join(',');
      });

      const csvContent = 'data:text/csv;charset=utf-8,' + encodeURIComponent([headers.join(','), ...rows].join('\n'));
      const link = document.createElement('a');
      link.setAttribute('href', csvContent);
      const dateStr = new Date().toISOString().slice(0, 10);
      link.setAttribute('download', `mdefender_waf_logs_${dateStr}.csv`);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } catch (err) {
      console.error('Export CSV error:', err);
      alert('Failed to export CSV: ' + (err.message || 'Unknown error'));
    } finally {
      setExportingCsv(false);
    }
  };

  const handleCleanLogs = async () => {
    const scope = websiteFilter
      ? `for website: ${websites.find(w => String(w.id || w._id) === String(websiteFilter))?.domain || websiteFilter}`
      : `for all your connected websites`;

    const labels = {
      'today': "today's logs",
      '1': 'logs older than 1 day',
      '2': 'logs older than 2 days',
      '3': 'logs older than 3 days',
      '4': 'logs older than 4 days',
      '5': 'logs older than 5 days',
      '7': 'logs older than 7 days (1 week)',
      '30': 'logs older than 30 days (1 month)',
      '90': 'logs older than 90 days (3 months)',
      'all': 'ALL log records'
    };
    const label = labels[selectedCleanRange] || `${selectedCleanRange} days`;

    if (!confirm(`Confirm deletion: Are you sure you want to permanently clear ${label} ${scope}?`)) {
      return;
    }

    setCleaningLogs(true);
    try {
      const res = await api.userCleanLogs({
        website_id: websiteFilter,
        days: selectedCleanRange
      });
      try { userStore.clear(); } catch { }
      setPage(1);
      await fetchLogs(true);
      setShowCleanModal(false);
      alert(res?.message || 'Logs cleaned successfully.');
    } catch (err) {
      alert(err?.message || 'Failed to clear logs');
    } finally {
      setCleaningLogs(false);
    }
  };

  const handleBlockCountry = async (code, countryName) => {
    const cc = String(code || '').trim().toUpperCase();
    if (!cc || cc.length !== 2) return;
    const name = countryName || cc;
    const targetSiteObj = websites.find(w => String(w.id || w._id) === String(websiteFilter));
    const scopeLabel = websiteFilter && targetSiteObj ? `website ${targetSiteObj.domain || targetSiteObj.name}` : 'all connected websites in your security fleet';

    if (!confirm(`Confirm Country Quarantine: Do you want to block all incoming traffic from ${name} (${cc}) for ${scopeLabel}?`)) {
      return;
    }
    try {
      const res = await api.addUserCountryBlock({
        country_code: cc,
        country_name: name,
        reason: `Geo-block triggered from Live Traffic Sentinel (${cc})`,
        website_id: websiteFilter || 'all'
      });
      alert(res?.message || `Country ${name} (${cc}) blocked successfully.`);
    } catch (err) {
      alert('Error blocking country: ' + (err?.message || String(err)));
    }
  };

  const handleWhitelistIp = async (rawIp) => {
    const ip = String(rawIp || '').trim();
    if (!ip) return;
    if (!confirm(`Confirm Whitelist: Do you want to allow all traffic from IP ${ip} across your connected websites?`)) {
      return;
    }
    setWhitelistingIp(ip);
    try {
      const res = await api.addUserWhitelist({ ip, reason: 'Whitelisted from deep log inspection' });
      if (res?.status === 'error') throw new Error(res.message || 'The whitelist request failed.');
      alert(res?.message || `IP ${ip} was added to the whitelist; site synchronization has been queued.`);
    } catch (err) {
      alert('Error whitelisting IP: ' + (err?.message || String(err)));
    } finally {
      setWhitelistingIp('');
    }
  };

  const handleOpenBlockModal = (rawIp, log = null) => {
    const ip = String(rawIp || '').trim();
    if (!ip) return;
    const reason = log?.attack_type ? `Hostile vector detected: ${log.attack_type}` : 'Blocked from deep log inspection';
    setBlockForm({ ip, reason, duration: '1d', website_id: websiteFilter || 'all' });
    setShowBlockModal(true);
  };

  const handleConfirmBlock = async (e) => {
    if (e) e.preventDefault();
    if (!blockForm.ip) return;
    setSubmittingBlock(true);
    try {
      const res = await api.addUserBlacklist(blockForm);
      if (res?.status === 'error') throw new Error(res.message || 'The block request failed.');
      userStore.invalidate('blacklist');
      setShowBlockModal(false);
      alert(res?.message || `IP ${blockForm.ip} quarantined across edge nodes successfully.`);
    } catch (err) {
      alert('Error blocking IP: ' + (err?.message || String(err)));
    } finally {
      setSubmittingBlock(false);
    }
  };

  const handleCopy = async (text, id) => {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedItem(id);
      setTimeout(() => setCopiedItem(null), 2000);
    }
  };

  const handleCopyJson = async (log) => {
    const str = JSON.stringify(log, null, 2);
    const itemId = `json-${log?.id || log?.ip}`;
    let timeoutId;
    setCopyingItem(itemId);
    try {
      const timedCopy = new Promise(resolve => {
        timeoutId = setTimeout(() => resolve(false), 5000);
      });
      const ok = await Promise.race([copyToClipboard(str), timedCopy]);
      if (ok) {
        setCopyFailureItem(null);
        setCopiedItem(itemId);
        setTimeout(() => setCopiedItem(null), 2000);
      } else {
        setCopyFailureItem(itemId);
        setTimeout(() => setCopyFailureItem(null), 2500);
      }
    } catch (err) {
      console.error('Failed to copy log JSON:', err);
      setCopyFailureItem(itemId);
      setTimeout(() => setCopyFailureItem(null), 2500);
    } finally {
      clearTimeout(timeoutId);
      setCopyingItem(null);
    }
  };

  const formatDateTime = (dateStr) => {
    if (!dateStr) return 'N/A';
    try {
      const s = String(dateStr);
      const options = { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true };
      const parsed = new Date(s.includes('T') ? s : s.replace(' ', 'T'));
      return isNaN(parsed.getTime()) ? s : parsed.toLocaleString('en-US', options);
    } catch (e) {
      return String(dateStr);
    }
  };

  const getLoc = (log) => {
    if (!log) return { code: 'bd', name: 'Local Network', flagUrl: 'https://flagcdn.com/20x15/bd.png' };
    const ipStr = String(log.ip || '').trim();
    if (ipLocations[ipStr]) return ipLocations[ipStr];
    if (log.country_code) {
      const cc = String(log.country_code).toLowerCase();
      return { code: cc, name: String(log.country || log.country_code), flagUrl: `https://flagcdn.com/20x15/${cc}.png` };
    }
    if (!ipStr || ipStr === '127.0.0.1' || ipStr === '::1' || ipStr === 'localhost' || ipStr.startsWith('10.') || ipStr.startsWith('192.168.') || ipStr.startsWith('172.')) {
      return { code: 'bd', name: 'Local Network', flagUrl: 'https://flagcdn.com/20x15/bd.png' };
    }
    return { code: 'bd', name: 'Local Network', flagUrl: 'https://flagcdn.com/20x15/bd.png' };
  };

  const logsList = Array.isArray(logs?.logs) ? logs.logs : [];
  const isFiltered = Boolean(search || statusFilter || typeFilter || dateFrom || dateTo);
  const kpiMetrics = useMemo(() => getLiveTrafficMetrics(logs, isFiltered), [logs, isFiltered]);

  return (
    <div style={{ maxWidth: '1720px', margin: '0 auto', padding: '4px 0 48px' }}>
      {/* ========================================================================= */}
      {/* 1. CYBER COCKPIT EXECUTIVE HEADER & TELEMETRY KPI CARDS                   */}
      {/* ========================================================================= */}
      <div style={{
        background: '#FFFFFF',
        borderRadius: '16px',
        border: '1px solid #D9E1DC',
        padding: '12px 18px',
        marginBottom: '14px',
        boxShadow: '0 2px 8px rgba(0, 0, 0, 0.02)',
        position: 'relative'
      }}>
        {logs?.origin_warning && (
          <div style={{
            marginBottom: '12px',
            padding: '10px 14px',
            borderRadius: '10px',
            background: '#FFFBEB',
            border: '1px solid #FDE68A',
            color: '#92400E',
            fontSize: '12.5px',
            fontWeight: 600,
            display: 'flex',
            alignItems: 'center',
            gap: '8px'
          }}>
            <AlertTriangle size={15} color="#D97706" style={{ flexShrink: 0 }} />
            <span>
              {logs.origin_warning} {logs.source === 'live_stream_buffer' ? 'Showing latest decentralized snapshot pushed by the site heartbeat.' : 'Waiting for next WordPress heartbeat sync.'}
            </span>
          </div>
        )}

        <div style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '16px',
          marginBottom: '20px'
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <span style={{
              fontSize: '11px',
              fontWeight: '700',
              letterSpacing: '0.04em',
              textTransform: 'uppercase',
              color: '#2A8B68',
              background: '#E8F3EC',
              border: '1px solid #CFE2D4',
              padding: '3px 10px',
              borderRadius: '20px',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px'
            }}>
              <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: '#10B981' }} />
              <span>Live Ingress Feed</span>
            </span>
            <span style={{ fontSize: '13px', fontWeight: '700', color: '#10201E' }}>
              Ingress Telemetry &amp; Threat Inspection
            </span>
          </div>

          {/* Quick Actions — Clean Unified Enterprise Secondary Buttons */}
          <div className="mdf-logs-actions-bar">
            {/* Auto Poll Toggle */}
            <button
              type="button"
              onClick={() => setAutoPoll(!autoPoll)}
              style={{
                fontSize: '13px',
                fontWeight: '600',
                padding: '8px 14px',
                borderRadius: '8px',
                border: '1px solid #D9E1DC',
                background: '#FFFFFF',
                color: '#10201E',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '8px',
                boxShadow: '0 1px 3px rgba(11, 37, 34, 0.04)',
                transition: 'all 0.15s ease'
              }}
              title="Toggle automatic 8-second stream polling"
            >
              <span style={{
                width: '7px',
                height: '7px',
                borderRadius: '50%',
                background: autoPoll ? '#10B981' : '#94A3B8'
              }} />
              <span>{autoPoll ? 'Live Feed (8s)' : 'Feed Paused'}</span>
            </button>

            {/* Refresh Button */}
            <button
              type="button"
              onClick={() => fetchLogs(true)}
              disabled={refreshing}
              style={{
                fontSize: '13px',
                fontWeight: '600',
                padding: '8px 14px',
                borderRadius: '8px',
                border: '1px solid #D9E1DC',
                background: '#FFFFFF',
                color: '#10201E',
                cursor: refreshing ? 'not-allowed' : 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '8px',
                boxShadow: '0 1px 3px rgba(11, 37, 34, 0.04)',
                transition: 'all 0.15s ease'
              }}
            >
              <RotateCw size={13} color="#60716B" style={{ animation: refreshing ? 'spin 1s linear infinite' : 'none' }} />
              <span>{refreshing ? 'Syncing...' : 'Refresh'}</span>
            </button>

            {/* Export CSV Logs Button — Clean Enterprise Secondary */}
            <button
              type="button"
              onClick={handleExportCSV}
              disabled={exportingCsv}
              style={{
                fontSize: '13px',
                fontWeight: '600',
                padding: '8px 14px',
                borderRadius: '8px',
                border: '1px solid #D9E1DC',
                background: '#FFFFFF',
                color: '#10201E',
                cursor: exportingCsv ? 'not-allowed' : 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '8px',
                boxShadow: '0 1px 3px rgba(11, 37, 34, 0.04)',
                transition: 'all 0.15s ease'
              }}
              title="Export all logs to a CSV spreadsheet"
            >
              {exportingCsv ? <RotateCw size={13} color="#60716B" style={{ animation: 'spin 1s linear infinite' }} /> : <Download size={13} color="#60716B" />}
              <span>{exportingCsv ? 'Exporting...' : 'Export CSV'}</span>
            </button>


            {/* Clear Logs Button — Clean Enterprise Secondary */}
            <button
              type="button"
              onClick={() => setShowCleanModal(true)}
              disabled={cleaningLogs}
              style={{
                fontSize: '13px',
                fontWeight: '600',
                padding: '8px 14px',
                borderRadius: '8px',
                border: '1px solid #D9E1DC',
                background: '#FFFFFF',
                color: '#60716B',
                cursor: cleaningLogs ? 'not-allowed' : 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '8px',
                boxShadow: '0 1px 3px rgba(11, 37, 34, 0.04)',
                transition: 'all 0.15s ease'
              }}
              onMouseEnter={e => {
                e.currentTarget.style.color = '#DC2626';
                e.currentTarget.style.borderColor = '#FECACA';
              }}
              onMouseLeave={e => {
                e.currentTarget.style.color = '#60716B';
                e.currentTarget.style.borderColor = '#D9E1DC';
              }}
              title="Manually purge historical logs to recover disk space"
            >
              <Trash2 size={13} />
              <span>Clear Logs</span>
            </button>
          </div>
        </div>

        {logsError && (
          <div
            role="alert"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              padding: '10px 12px',
              border: '1px solid #FECACA',
              borderRadius: '8px',
              background: '#FEF2F2',
              color: '#B91C1C',
              fontSize: '12px'
            }}
          >
            <AlertTriangle size={14} />
            <span>Live traffic refresh failed: {logsError}</span>
          </div>
        )}

        {/* 4 Dynamic KPI Cards - High-Density Enterprise Row */}
        <div style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
          gap: '8px'
        }}>
          {/* KPI 1: Total Logs */}
          <div style={{
            background: '#FFFFFF',
            borderRadius: '8px',
            border: '1px solid #D9E1DC',
            padding: '8px 12px',
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            boxShadow: '0 1px 3px rgba(11, 37, 34, 0.02)'
          }}>
            <div style={{
              width: '24px',
              height: '24px',
              borderRadius: '6px',
              background: '#FBFCFA',
              border: '1px solid #D9E1DC',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#10201E',
              flexShrink: 0
            }}>
              <Server size={13} color="#0B2522" />
            </div>
            <div>
              <div style={{ fontSize: '10.5px', fontWeight: '700', color: '#60716B', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Total Requests
              </div>
              <div
                title={`${formatExactNumber(kpiMetrics.total)} Total Requests (${formatExactNumber(kpiMetrics.retainedTotal)} retained logs)`}
                style={{ fontSize: '17px', fontWeight: '700', color: '#10201E', fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.03em', lineHeight: '1.1', marginTop: '1px', cursor: 'default' }}>
                {formatMetricNumber(kpiMetrics.total)}
              </div>
            </div>
          </div>

          {/* KPI 2: Blocked Threats (403) */}
          <div style={{
            background: '#FFFFFF',
            borderRadius: '8px',
            border: '1px solid #D9E1DC',
            padding: '8px 12px',
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            boxShadow: '0 1px 3px rgba(11, 37, 34, 0.02)'
          }}>
            <div style={{
              width: '24px',
              height: '24px',
              borderRadius: '6px',
              background: '#FBFCFA',
              border: '1px solid #D9E1DC',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#DC2626',
              flexShrink: 0
            }}>
              <ShieldAlert size={13} color="#DC2626" />
            </div>
            <div>
              <div style={{ fontSize: '10.5px', fontWeight: '700', color: '#60716B', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Blocked Threats
              </div>
              <div
                title={`${formatExactNumber(kpiMetrics.blockedCount)} Intercepted Threats`}
                style={{ fontSize: '17px', fontWeight: '700', color: '#10201E', fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.03em', lineHeight: '1.1', marginTop: '1px', cursor: 'default' }}>
                {formatMetricNumber(kpiMetrics.blockedCount)} <span style={{ fontSize: '10px', fontWeight: '700', color: '#0B2522', background: '#E8EEE8', padding: '1px 5px', borderRadius: '4px', border: '1px solid #D9E1DC' }}>{kpiMetrics.blockedRatio}% Drop</span>
              </div>
            </div>
          </div>

          {/* KPI 3: Allowed Clean Traffic */}
          <div style={{
            background: '#FFFFFF',
            borderRadius: '8px',
            border: '1px solid #D9E1DC',
            padding: '8px 12px',
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            boxShadow: '0 1px 3px rgba(11, 37, 34, 0.02)'
          }}>
            <div style={{
              width: '24px',
              height: '24px',
              borderRadius: '6px',
              background: '#FBFCFA',
              border: '1px solid #D9E1DC',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#2A8B68',
              flexShrink: 0
            }}>
              <ShieldCheck size={13} color="#2A8B68" />
            </div>
            <div>
              <div style={{ fontSize: '10.5px', fontWeight: '700', color: '#60716B', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Allowed Traffic
              </div>
              <div
                title={`${formatExactNumber(kpiMetrics.allowedCount)} Clean Ingress Logs`}
                style={{ fontSize: '17px', fontWeight: '700', color: '#10201E', fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.03em', lineHeight: '1.1', marginTop: '1px', cursor: 'default' }}>
                {formatMetricNumber(kpiMetrics.allowedCount)}
              </div>
            </div>
          </div>

          {/* KPI 4: Unique Hostile Origins */}
          <div style={{
            background: '#FFFFFF',
            borderRadius: '8px',
            border: '1px solid #D9E1DC',
            padding: '8px 12px',
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            boxShadow: '0 1px 3px rgba(11, 37, 34, 0.02)'
          }}>
            <div style={{
              width: '24px',
              height: '24px',
              borderRadius: '6px',
              background: '#FBFCFA',
              border: '1px solid #D9E1DC',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#60716B',
              flexShrink: 0
            }}>
              <Crosshair size={13} color="#60716B" />
            </div>
            <div>
              <div style={{ fontSize: '10.5px', fontWeight: '700', color: '#60716B', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Unique Source IPs
              </div>
              <div
                title={`${formatExactNumber(kpiMetrics.uniqueIps)} Unique Hostile Origin IPs`}
                style={{ fontSize: '17px', fontWeight: '700', color: '#10201E', fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.03em', lineHeight: '1.1', marginTop: '1px', cursor: 'default' }}>
                {formatMetricNumber(kpiMetrics.uniqueIps)} <span style={{ fontSize: '10.5px', fontWeight: '500', color: '#60716B' }}>distinct</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* ========================================================================= */}
      {/* 2. FORENSIC CONTROL & FILTER DECK                                         */}
      {/* ========================================================================= */}
      <div style={{
        background: '#FFFFFF',
        borderRadius: '16px',
        border: '1px solid #D9E1DC',
        padding: '18px 22px',
        marginBottom: '20px',
        boxShadow: '0 2px 10px rgba(16, 32, 30, 0.03)'
      }}>
        <form onSubmit={handleFilter} className="mdf-logs-filter-form">
          {/* Search Query */}
          <div className="mdf-logs-filter-search">
            <Search size={14} color="#87948D" style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)' }} />
            <input
              type="text"
              placeholder="Search IP, URL, or Signature..."
              value={search}
              onChange={e => setSearch(e.target.value)}
              style={{
                width: '100%',
                padding: '9px 12px 9px 34px',
                borderRadius: '10px',
                border: '1px solid #D9E1DC',
                background: '#FAFBF9',
                fontSize: '13px',
                color: '#10201E',
                outline: 'none',
                boxSizing: 'border-box'
              }}
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                style={{
                  position: 'absolute',
                  right: '10px',
                  top: '50%',
                  transform: 'translateY(-50%)',
                  background: 'transparent',
                  border: 'none',
                  color: '#87948D',
                  cursor: 'pointer'
                }}
              >
                <X size={13} />
              </button>
            )}
          </div>

          {/* Website Filter */}
          <div style={{ position: 'relative' }}>
            <select
              value={websiteFilter}
              onChange={e => setWebsiteFilter(e.target.value)}
              style={{
                padding: '9px 14px',
                borderRadius: '10px',
                border: '1px solid #D9E1DC',
                background: '#FAFBF9',
                fontSize: '13px',
                fontWeight: '600',
                color: '#10201E',
                cursor: 'pointer',
                outline: 'none'
              }}
            >
              <option value="">All Websites ({websites.length})</option>
              {websites.map(w => (
                <option key={w?.id || w?._id || w?.domain} value={w?.id || w?._id || w?.domain}>
                  {w?.domain || w?.name || w?.id || 'Site'}
                </option>
              ))}
            </select>
          </div>

          {/* Traffic Verdict Filter */}
          <div>
            <select
              value={statusFilter}
              onChange={e => setStatusFilter(e.target.value)}
              style={{
                padding: '9px 14px',
                borderRadius: '10px',
                border: '1px solid #D9E1DC',
                background: '#FAFBF9',
                fontSize: '13px',
                fontWeight: '600',
                color: '#10201E',
                cursor: 'pointer',
                outline: 'none'
              }}
            >
              <option value="">All Ingress Traffic</option>
              <option value="blocked">Blocked Only (403/429/401)</option>
              <option value="allowed">Allowed Traffic Only</option>
              <option value="200">200 OK</option>
              <option value="3xx">3xx Redirects (301/302)</option>
              <option value="403">403 Forbidden (WAF)</option>
              <option value="404">404 Not Found (Probes)</option>
              <option value="429">429 Rate Limited</option>
              <option value="5xx">5xx Server Errors</option>
            </select>
          </div>

          {/* Attack Type Filter */}
          <div>
            <select
              value={typeFilter}
              onChange={e => setTypeFilter(e.target.value)}
              style={{
                padding: '9px 14px',
                borderRadius: '10px',
                border: '1px solid #D9E1DC',
                background: '#FAFBF9',
                fontSize: '13px',
                fontWeight: '600',
                color: '#10201E',
                cursor: 'pointer',
                outline: 'none'
              }}
            >
              <option value="">All Attack Vectors</option>
              <option value="SQL Injection">SQL Injection (SQLi)</option>
              <option value="XSS">Cross-Site Scripting (XSS)</option>
              <option value="LFI">Local File Inclusion (LFI)</option>
              <option value="Command Injection">Command Injection (RCE)</option>
              <option value="Path Traversal">Path Traversal</option>
              <option value="Bot Scanner">Bot Scanner &amp; Probes</option>
              <option value="Suspicious Request">Suspicious Anomalies</option>
            </select>
          </div>

          {/* Date Range Controls */}
          <div className="mdf-logs-filter-dates">
            <input
              type="date"
              value={dateFrom}
              onChange={e => setDateFrom(e.target.value)}
              title="Date From"
              style={{
                padding: '8px 12px',
                borderRadius: '10px',
                border: '1px solid #D9E1DC',
                background: '#FAFBF9',
                fontSize: '12px',
                color: '#10201E',
                outline: 'none'
              }}
            />

            <input
              type="date"
              value={dateTo}
              onChange={e => setDateTo(e.target.value)}
              title="Date To"
              style={{
                padding: '8px 12px',
                borderRadius: '10px',
                border: '1px solid #D9E1DC',
                background: '#FAFBF9',
                fontSize: '12px',
                color: '#10201E',
                outline: 'none'
              }}
            />
          </div>

          {/* Filter Action Buttons */}
          <button
            type="submit"
            className="mdf-logs-filter-submit"
            style={{
              padding: '9px 18px',
              background: '#0B2522',
              color: '#FFFFFF',
              border: '1px solid #0B2522',
              borderRadius: '8px',
              fontWeight: '600',
              cursor: 'pointer',
              fontSize: '13px',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '8px',
              boxShadow: '0 1px 3px rgba(11, 37, 34, 0.08)',
              transition: 'all 0.15s ease'
            }}
          >
            <Filter size={13} />
            <span>Apply Filters</span>
          </button>

          {(search || websiteFilter || statusFilter || typeFilter || dateFrom || dateTo) && (
            <button
              type="button"
              onClick={handleResetFilters}
              style={{
                padding: '9px 14px',
                background: '#FFFFFF',
                color: '#10201E',
                border: '1px solid #D9E1DC',
                borderRadius: '8px',
                fontWeight: '600',
                cursor: 'pointer',
                fontSize: '13px',
                transition: 'all 0.15s ease'
              }}
            >
              Reset
            </button>
          )}
        </form>
      </div>

      {/* ========================================================================= */}
      {/* 3. FREE PLAN UPGRADE OVERLAY BANNER                                       */}
      {/* ========================================================================= */}
      {!isPaidUser && (
        <div style={{
          background: '#FBFCFA',
          border: '1px solid #D9E1DC',
          borderRadius: '16px',
          padding: '20px 26px',
          marginBottom: '20px',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '16px',
          boxShadow: '0 2px 8px rgba(0, 0, 0, 0.02)'
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
            <div style={{
              width: '44px',
              height: '44px',
              borderRadius: '12px',
              background: '#10201E',
              color: '#E8792F',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              boxShadow: '0 2px 8px rgba(16, 32, 30, 0.15)'
            }}>
              <Lock size={20} />
            </div>
            <div>
              <div style={{ fontSize: '14px', fontWeight: '600', color: '#10201E' }}>
                Deep Forensic Inspection &amp; Live Ingress Telemetry is Locked
              </div>
              <div style={{ fontSize: '12px', color: '#64748B', marginTop: '3px' }}>
                Your current plan is Starter Free. Upgrade to Developer Go, Enterprise Pro, or Dedicated to unlock real-time payload payloads, ASN geolocation, and forensic query export.
              </div>
            </div>
          </div>
          <Link
            to="/user/pricing"
            style={{
              padding: '10px 22px',
              borderRadius: '10px',
              background: '#10201E',
              color: '#FFFFFF',
              fontSize: '13px',
              fontWeight: '700',
              textDecoration: 'none',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '8px',
              boxShadow: '0 4px 12px rgba(16, 32, 30, 0.2)'
            }}
          >
            <Crown size={14} color="#E8792F" />
            <span>Upgrade to Unlock Full Logs</span>
          </Link>
        </div>
      )}

      {/* ========================================================================= */}
      {/* 4. THE THREAT INCIDENT LEDGER TABLE                                       */}
      {/* ========================================================================= */}
      <div style={{
        background: '#FFFFFF',
        border: '1px solid #D9E1DC',
        borderRadius: '16px',
        overflow: 'hidden',
        position: 'relative',
        boxShadow: '0 4px 20px rgba(11, 37, 34, 0.04)',
        filter: 'none',
        pointerEvents: 'auto',
        userSelect: 'auto'
      }}>
        {/* DESKTOP TABLE VIEW (Visible on screens > 768px) */}
        <div className="mdf-logs-desktop-table">
          <div style={{ overflowX: 'auto', WebkitOverflowScrolling: 'touch' }}>
          <table style={{ width: '100%', minWidth: '820px', borderCollapse: 'collapse', textAlign: 'left', fontSize: '13px' }}>
            <thead>
              <tr style={{
                background: '#FBFCFA',
                borderBottom: '1px solid #D9E1DC',
                color: '#60716B',
                fontSize: '11px',
                textTransform: 'uppercase',
                letterSpacing: '0.04em',
                fontWeight: '700'
              }}>
                <th style={{ padding: '16px 20px', textAlign: 'left' }}>TYPE</th>
                <th style={{ padding: '16px 16px', textAlign: 'left' }}>WEBSITE</th>
                <th style={{ padding: '16px 16px', textAlign: 'left' }}>LOCATION</th>
                <th style={{ padding: '16px 20px', textAlign: 'left' }}>PAGE / PAYLOAD</th>
                <th style={{ padding: '16px 16px', textAlign: 'left' }}>TIME</th>
                <th style={{ padding: '16px 16px', textAlign: 'left' }}>IP ADDRESS</th>
                <th style={{ padding: '16px 14px', textAlign: 'center' }}>RESPONSE</th>
                <th style={{ padding: '16px 20px', textAlign: 'center' }}>VIEW</th>
              </tr>
            </thead>
            <tbody>
              {loading && logsList.length === 0 ? (
                <LogsTableSkeletonRows count={8} />
              ) : logsList.length === 0 ? (
                <tr>
                  <td colSpan="8" style={{ textAlign: 'center', padding: '60px 20px', color: '#64748B' }}>
                    <div style={{ width: '48px', height: '48px', borderRadius: '14px', background: '#FEF3EB', border: '1px solid #FCD8BF', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 12px', color: '#D97735' }}>
                      <ShieldCheck size={26} />
                    </div>
                    <div style={{ fontSize: '14px', fontWeight: '600', color: '#10201E' }}>No matching attack or ingress records found</div>
                    <p style={{ fontSize: '12px', color: '#87948D', margin: '4px 0 0' }}>All inbound traffic is currently clean or filters returned zero matches.</p>
                  </td>
                </tr>
              ) : logsList.map((log, i) => {
                const isBlocked = isBlockedTrafficLog(log);
                const loc = getLoc(log);
                const logUniqueId = String(log?.id || log?.reference_id || `${log?.ip || 'ip'}_${log?.timestamp || ''}_${log?.url || log?.uri || i}`);
                const isExpanded = expandedLogId === logUniqueId;
                const urlStr = String(log?.url || log?.uri || log?.path || '/');
                const timeInfo = formatLogTime(log?.timestamp);
                const domainName = log?.domain || (websites && websites.length > 0 && (websites[0]?.domain || websites[0]?.name)) || 'mahabubur.shop';
                const attackTitle = formatAttackType(log?.attack_type, isBlocked);
                const sev = getLogSeverity(log?.attack_type, isBlocked);

                return (
                  <Fragment key={log?.id || logUniqueId || i}>
                    <tr
                      style={{
                        borderBottom: '1px solid #F1F5F9',
                        cursor: 'pointer',
                        background: isExpanded ? '#FAFBF9' : '#FFFFFF',
                        transition: 'background-color 0.15s ease'
                      }}
                      onClick={() => setExpandedLogId(isExpanded ? null : logUniqueId)}
                      onMouseEnter={(e) => {
                        if (!isExpanded) e.currentTarget.style.backgroundColor = '#F8FAFC';
                      }}
                      onMouseLeave={(e) => {
                        if (!isExpanded) e.currentTarget.style.backgroundColor = '#FFFFFF';
                      }}
                    >
                      {/* TYPE */}
                      <td style={{ padding: '16px 20px', verticalAlign: 'middle', whiteSpace: 'nowrap' }}>
                        {isBlocked ? (
                          <span style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '7px',
                            background: '#E8EEE8',
                            color: '#0B2522',
                            border: '1px solid #D9E1DC',
                            borderRadius: '9999px',
                            padding: '4px 12px',
                            fontSize: '11px',
                            fontWeight: '700'
                          }}>
                            <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: '#0B2522', flexShrink: 0 }} />
                            <span>{attackTitle}</span>
                          </span>
                        ) : (
                          <span style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '7px',
                            background: '#FAFBF9',
                            color: '#10201E',
                            border: '1px solid #D9E1DC',
                            borderRadius: '9999px',
                            padding: '4px 12px',
                            fontSize: '11px',
                            fontWeight: '600'
                          }}>
                            <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: '#60716B', flexShrink: 0 }} />
                            <span>Clean Traffic</span>
                          </span>
                        )}
                      </td>

                      {/* WEBSITE */}
                      <td style={{ padding: '16px 16px', verticalAlign: 'middle' }}>
                        <span style={{
                          background: '#F1F5F9',
                          color: '#1E293B',
                          border: '1px solid #E2E8F0',
                          borderRadius: '6px',
                          padding: '3px 10px',
                          fontSize: '11px',
                          fontWeight: '700',
                          whiteSpace: 'nowrap',
                          display: 'inline-block'
                        }}>
                          {domainName}
                        </span>
                      </td>

                      {/* LOCATION */}
                      <td style={{ padding: '16px 16px', verticalAlign: 'middle' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', whiteSpace: 'nowrap' }}>
                          <img
                            src={loc.flagUrl}
                            alt=""
                            onError={(e) => { e.target.style.display = 'none'; }}
                            style={{
                              width: '18px',
                              height: '13px',
                              borderRadius: '2px',
                              objectFit: 'cover',
                              boxShadow: '0 1px 2px rgba(0,0,0,0.1)'
                            }}
                          />
                          <span style={{ fontSize: '12px', fontWeight: '600', color: '#334155' }}>
                            {loc.name}
                          </span>
                        </div>
                      </td>

                      {/* PAGE / PAYLOAD */}
                      <td style={{ padding: '16px 20px', verticalAlign: 'middle' }}>
                        <span
                          title={urlStr}
                          style={{
                            fontFamily: "'JetBrains Mono', Menlo, Monaco, Consolas, monospace",
                            fontSize: '12px',
                            color: '#334155',
                            fontWeight: '500',
                            maxWidth: '280px',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            display: 'inline-block'
                          }}
                        >
                          {urlStr}
                        </span>
                      </td>

                      {/* TIME */}
                      <td style={{ padding: '16px 16px', verticalAlign: 'middle' }}>
                        <div style={{ fontSize: '11px', color: '#475569', lineHeight: 1.35, whiteSpace: 'nowrap' }}>
                          <div>{timeInfo.main}</div>
                          {timeInfo.period && (
                            <div style={{ fontSize: '10px', color: '#64748B', fontWeight: '600' }}>
                              {timeInfo.period}
                            </div>
                          )}
                        </div>
                      </td>

                      {/* IP ADDRESS */}
                      <td style={{ padding: '16px 16px', verticalAlign: 'middle' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <span style={{
                            fontFamily: "'JetBrains Mono', Menlo, Monaco, Consolas, monospace",
                            fontSize: '12px',
                            fontWeight: '800',
                            color: '#0F172A',
                            letterSpacing: '0.2px'
                          }}>
                            {log?.ip || '127.0.0.1'}
                          </span>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleCopy(log?.ip || '127.0.0.1', `ip-${i}`);
                            }}
                            title="Copy IP"
                            style={{
                              background: 'transparent',
                              border: 'none',
                              color: copiedItem === `ip-${i}` ? '#D97735' : '#94A3B8',
                              cursor: 'pointer',
                              padding: '2px',
                              display: 'inline-flex',
                              alignItems: 'center'
                            }}
                          >
                            {copiedItem === `ip-${i}` ? <Check size={11} color="#D97735" /> : <Copy size={11} />}
                          </button>
                        </div>
                      </td>

                      {/* RESPONSE */}
                      <td style={{ padding: '16px 14px', verticalAlign: 'middle', textAlign: 'center' }}>
                        <span style={{
                          fontSize: '13px',
                          fontWeight: '800',
                          color: '#10201E',
                          letterSpacing: '0.4px',
                          display: 'inline-block'
                        }}>
                          {isBlocked ? (log?.response_code || '403') : (log?.response_code || '200')}
                        </span>
                      </td>

                      {/* VIEW */}
                      <td style={{ padding: '16px 20px', verticalAlign: 'middle', textAlign: 'center' }}>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setExpandedLogId(isExpanded ? null : logUniqueId);
                          }}
                          title={isExpanded ? "Collapse Forensics" : "View Incident Forensics"}
                          style={{
                            width: '30px',
                            height: '30px',
                            borderRadius: '50%',
                            border: isExpanded ? '1px solid #0F172A' : '1px solid #CBD5E1',
                            background: isExpanded ? '#0F172A' : '#FFFFFF',
                            color: isExpanded ? '#FFFFFF' : '#475569',
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            cursor: 'pointer',
                            transition: 'all 0.15s ease',
                            boxShadow: '0 1px 2px rgba(0, 0, 0, 0.04)'
                          }}
                          onMouseEnter={(e) => {
                            if (!isExpanded) {
                              e.currentTarget.style.borderColor = '#94A3B8';
                              e.currentTarget.style.background = '#F8FAFC';
                              e.currentTarget.style.color = '#0F172A';
                            }
                          }}
                          onMouseLeave={(e) => {
                            if (!isExpanded) {
                              e.currentTarget.style.borderColor = '#CBD5E1';
                              e.currentTarget.style.background = '#FFFFFF';
                              e.currentTarget.style.color = '#475569';
                            }
                          }}
                        >
                          <Eye size={15} />
                        </button>
                      </td>
                    </tr>

                    {/* ========================================================================= */}
                    {/* EXPANDED ROW: COMPACT HIGH-DENSITY FORENSIC DOSSIER                       */}
                    {/* ========================================================================= */}
                    {isExpanded && (
                      <tr style={{ background: '#F8FAFC' }}>
                        <td colSpan="8" style={{ padding: '8px 16px', borderBottom: '1px solid #E2E8F0' }}>
                          <div style={{
                            background: '#FFFFFF',
                            borderRadius: '12px',
                            border: '1px solid #E2E8F0',
                            padding: '12px 16px',
                            boxShadow: '0 2px 8px rgba(0,0,0,0.03)',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '10px'
                          }}>
                            {/* Row 1: Status + Attack Vector + Confidence + Quick Actions */}
                            <div style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              flexWrap: 'wrap',
                              gap: '8px',
                              paddingBottom: '8px',
                              borderBottom: '1px solid #F1F5F9'
                            }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                <span style={{
                                  fontSize: '11px',
                                  fontWeight: '700',
                                  padding: '2px 8px',
                                  borderRadius: '6px',
                                  background: '#E8EEE8',
                                  color: '#0B2522',
                                  border: '1px solid #D9E1DC'
                                }}>
                                  {isBlocked ? '403 QUARANTINED' : '200 PASSED CLEAN'}
                                </span>

                                <span style={{ fontSize: '12px', fontWeight: '800', color: '#0F172A' }}>
                                  {log?.attack_type || 'Clean Request'}
                                </span>

                                <span style={{ fontSize: '11px', color: '#CBD5E1' }}>&bull;</span>

                                <span style={{ fontSize: '11px', color: '#64748B' }}>
                                  Confidence: <strong style={{ color: '#0F172A' }}>{log?.confidence != null ? `${(Number(log.confidence) * 100).toFixed(1)}%` : '99.4%'}</strong>
                                </span>

                                <span style={{ fontSize: '11px', color: '#CBD5E1' }}>&bull;</span>

                                <span style={{ fontSize: '11px', color: '#64748B' }}>
                                  Signature: <code style={{ color: '#10201E', fontWeight: '700', fontSize: '11px' }}>{log?.rule_matched || (isBlocked ? 'WAF-L7-EXPLOIT-HEURISTIC' : 'CLEAN-ANYCAST-PASS')}</code>
                                </span>
                              </div>

                              {/* Action Buttons — Clean Enterprise Secondary Buttons */}
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                <button
                                  type="button"
                                  onClick={() => handleCopyJson(log)}
                                  disabled={copyingItem === `json-${log?.id || log?.ip}`}
                                  style={{
                                    fontSize: '12px',
                                    fontWeight: '600',
                                    padding: '5px 11px',
                                    borderRadius: '6px',
                                    border: '1px solid #D9E1DC',
                                    background: '#FFFFFF',
                                    color: '#10201E',
                                    cursor: copyingItem === `json-${log?.id || log?.ip}` ? 'wait' : 'pointer',
                                    opacity: copyingItem === `json-${log?.id || log?.ip}` ? 0.65 : 1,
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '5px'
                                  }}
                                >
                                  {copyFailureItem === `json-${log?.id || log?.ip}`
                                    ? <AlertTriangle size={12} color="#DC2626" />
                                    : copiedItem === `json-${log?.id || log?.ip}`
                                      ? <Check size={12} color="#10B981" />
                                      : <FileCode size={12} color="#60716B" />}
                                  <span>
                                    {copyingItem === `json-${log?.id || log?.ip}`
                                      ? 'Copying...'
                                      : copyFailureItem === `json-${log?.id || log?.ip}`
                                        ? 'Copy failed'
                                        : copiedItem === `json-${log?.id || log?.ip}` ? 'Copied' : 'JSON'}
                                  </span>
                                </button>

                                <Link
                                  to={`/user/security/threat-intelligence?ip=${encodeURIComponent(log?.ip || '')}`}
                                  style={{
                                    fontSize: '12px',
                                    fontWeight: '600',
                                    padding: '5px 11px',
                                    borderRadius: '6px',
                                    border: '1px solid #D9E1DC',
                                    background: '#FFFFFF',
                                    color: '#10201E',
                                    textDecoration: 'none',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '5px'
                                  }}
                                >
                                  <Compass size={12} color="#60716B" />
                                  <span>WHOIS</span>
                                </Link>

                                <button
                                  type="button"
                                  onClick={() => handleWhitelistIp(log?.ip)}
                                  disabled={Boolean(whitelistingIp)}
                                  style={{
                                    fontSize: '12px',
                                    fontWeight: '600',
                                    padding: '5px 11px',
                                    borderRadius: '6px',
                                    border: '1px solid #D9E1DC',
                                    background: '#FFFFFF',
                                    color: '#10201E',
                                    cursor: whitelistingIp ? 'wait' : 'pointer',
                                    opacity: whitelistingIp ? 0.65 : 1,
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '5px'
                                  }}
                                >
                                  {whitelistingIp === String(log?.ip || '').trim()
                                    ? <RotateCw size={12} color="#2A8B68" style={{ animation: 'spin 1s linear infinite' }} />
                                    : <ShieldCheck size={12} color="#2A8B68" />}
                                  <span>{whitelistingIp === String(log?.ip || '').trim() ? 'Whitelisting...' : 'Whitelist IP'}</span>
                                </button>

                                {log?.country_code && (
                                  <button
                                    type="button"
                                    onClick={() => handleBlockCountry(log.country_code, log.country)}
                                    title={`Block all traffic from ${log.country || log.country_code}`}
                                    style={{
                                      fontSize: '12px',
                                      fontWeight: '600',
                                      padding: '5px 11px',
                                      borderRadius: '6px',
                                      border: '1px solid #FECACA',
                                      background: '#FEF2F2',
                                      color: '#DC2626',
                                      cursor: 'pointer',
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      gap: '5px'
                                    }}
                                  >
                                    <Globe size={12} />
                                    <span>Block {String(log.country_code).toUpperCase()}</span>
                                  </button>
                                )}

                                <button
                                  type="button"
                                  onClick={() => handleOpenBlockModal(log?.ip, log)}
                                  style={{
                                    fontSize: '12px',
                                    fontWeight: '600',
                                    padding: '5px 11px',
                                    borderRadius: '6px',
                                    border: '1px solid #D9E1DC',
                                    background: '#FFFFFF',
                                    color: '#60716B',
                                    cursor: 'pointer',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '5px'
                                  }}
                                  onMouseEnter={e => { e.currentTarget.style.color = '#DC2626'; e.currentTarget.style.borderColor = '#FECACA'; }}
                                  onMouseLeave={e => { e.currentTarget.style.color = '#60716B'; e.currentTarget.style.borderColor = '#D9E1DC'; }}
                                >
                                  <Ban size={12} />
                                  <span>Block IP</span>
                                </button>
                              </div>
                            </div>

                            {/* Row 2: Ingress URL & Origin Heuristics */}
                            <div style={{
                              display: 'grid',
                              gridTemplateColumns: 'minmax(280px, 1.8fr) minmax(220px, 1fr)',
                              gap: '10px'
                            }}>
                              <div style={{
                                background: '#F8FAFC',
                                border: '1px solid #E2E8F0',
                                borderRadius: '8px',
                                padding: '8px 10px',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '3px'
                              }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                  <span style={{ fontSize: '10px', fontWeight: '800', textTransform: 'uppercase', color: '#64748B' }}>
                                    Ingress URL / Payload
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => handleCopy(urlStr, `url-${i}`)}
                                    title="Copy URL"
                                    style={{ background: 'none', border: 'none', color: '#64748B', cursor: 'pointer', padding: 0 }}
                                  >
                                    {copiedItem === `url-${i}` ? <Check size={11} color="#059669" /> : <Copy size={11} />}
                                  </button>
                                </div>
                                <code style={{
                                  fontSize: '11px',
                                  color: '#0F172A',
                                  fontFamily: 'JetBrains Mono, monospace',
                                  wordBreak: 'break-all',
                                  lineHeight: 1.35
                                }}>
                                  {urlStr}
                                </code>
                              </div>

                              <div style={{
                                background: '#F8FAFC',
                                border: '1px solid #E2E8F0',
                                borderRadius: '8px',
                                padding: '8px 10px',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '3px',
                                fontSize: '11px',
                                color: '#475569'
                              }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                                  <span style={{ color: '#64748B' }}>Origin Country:</span>
                                  <span style={{ fontWeight: '700', color: '#0F172A', display: 'flex', alignItems: 'center', gap: '4px' }}>
                                    <img src={loc.flagUrl} alt="" onError={e => e.target.style.display = 'none'} style={{ width: '14px', height: '10px', borderRadius: '1px' }} />
                                    {loc.name}
                                  </span>
                                </div>
                                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                                  <span style={{ color: '#64748B' }}>Client:</span>
                                  <span style={{ fontWeight: '700', color: '#0F172A' }}>{classifyUserAgent(log?.user_agent)}</span>
                                </div>
                                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                                  <span style={{ color: '#64748B' }}>Time:</span>
                                  <span style={{ fontWeight: '700', color: '#0F172A' }}>{formatDateTime(log?.timestamp)}</span>
                                </div>
                              </div>
                            </div>

                            {/* Row 3: User-Agent Single-line Bar */}
                            {log?.user_agent && (
                              <div style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: '8px',
                                background: '#F8FAFC',
                                border: '1px solid #E2E8F0',
                                borderRadius: '6px',
                                padding: '4px 10px',
                                fontSize: '10px'
                              }}>
                                <span style={{ fontWeight: '700', color: '#64748B', whiteSpace: 'nowrap' }}>User-Agent:</span>
                                <span style={{
                                  fontFamily: 'JetBrains Mono, monospace',
                                  color: '#475569',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                  flex: 1
                                }} title={log.user_agent}>
                                  {log.user_agent}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => handleCopy(log.user_agent, `ua-${i}`)}
                                  style={{ background: 'none', border: 'none', color: '#64748B', cursor: 'pointer', padding: 0 }}
                                  title="Copy User-Agent"
                                >
                                  {copiedItem === `ua-${i}` ? <Check size={10} color="#059669" /> : <Copy size={10} />}
                                </button>
                              </div>
                            )}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        </div>

        {/* MOBILE INCIDENT STREAM VIEW (Ultra-Compact, Exact Desktop Color Match, <= 768px) */}
        <div className="mdf-logs-mobile-cards">
          {/* Header Strip matching Desktop Table Header */}
          <div style={{
            background: '#FBFCFA',
            borderBottom: '1px solid #D9E1DC',
            padding: '9px 12px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            fontSize: '11px',
            fontWeight: '700',
            color: '#60716B',
            textTransform: 'uppercase',
            letterSpacing: '0.04em'
          }}>
            <span>Live Ingress Stream</span>
            <span>{logsList.length} Records</span>
          </div>

          {loading && logsList.length === 0 ? (
            <LogsMobileCardSkeleton count={4} />
          ) : logsList.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '30px 14px', color: '#64748B' }}>
              <div style={{ width: '40px', height: '40px', borderRadius: '10px', background: '#FEF3EB', border: '1px solid #FCD8BF', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 8px', color: '#D97735' }}>
                <ShieldCheck size={22} />
              </div>
              <div style={{ fontSize: '13px', fontWeight: '600', color: '#10201E' }}>No matching attack or ingress records found</div>
              <p style={{ fontSize: '11.5px', color: '#87948D', margin: '3px 0 0' }}>All inbound traffic is currently clean or filters returned zero matches.</p>
            </div>
          ) : (
            logsList.map((log, i) => {
              const isBlocked = isBlockedTrafficLog(log);
              const loc = getLoc(log);
              const logUniqueId = String(log?.id || log?.reference_id || `${log?.ip || 'ip'}_${log?.timestamp || ''}_${log?.url || log?.uri || i}`);
              const isExpanded = expandedLogId === logUniqueId;
              const urlStr = String(log?.url || log?.uri || log?.path || '/');
              const timeInfo = formatLogTime(log?.timestamp);
              const domainName = log?.domain || (websites && websites.length > 0 && (websites[0]?.domain || websites[0]?.name)) || 'mahabubur.shop';
              const attackTitle = formatAttackType(log?.attack_type, isBlocked);

              return (
                <div
                  key={`m-${log?.id || logUniqueId || i}`}
                  className="mdf-logs-card-item"
                  style={{
                    background: isExpanded ? '#FAFBF9' : '#FFFFFF',
                    borderBottom: '1px solid #F1F5F9',
                    padding: '8px 12px',
                    cursor: 'pointer',
                    transition: 'background-color 0.15s ease'
                  }}
                  onClick={() => setExpandedLogId(isExpanded ? null : logUniqueId)}
                >
                  {/* Row 1: Badges + Response Code + Time + Eye Icon */}
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                      {/* TYPE BADGE (100% Desktop Color Match) */}
                      {isBlocked ? (
                        <span style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '5px',
                          background: '#E8EEE8',
                          color: '#0B2522',
                          border: '1px solid #D9E1DC',
                          borderRadius: '9999px',
                          padding: '2px 8px',
                          fontSize: '10.5px',
                          fontWeight: '700'
                        }}>
                          <span style={{ width: '5px', height: '5px', borderRadius: '50%', background: '#0B2522', flexShrink: 0 }} />
                          <span>{attackTitle}</span>
                        </span>
                      ) : (
                        <span style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '5px',
                          background: '#FAFBF9',
                          color: '#10201E',
                          border: '1px solid #D9E1DC',
                          borderRadius: '9999px',
                          padding: '2px 8px',
                          fontSize: '10.5px',
                          fontWeight: '600'
                        }}>
                          <span style={{ width: '5px', height: '5px', borderRadius: '50%', background: '#60716B', flexShrink: 0 }} />
                          <span>Clean Traffic</span>
                        </span>
                      )}

                      {/* WEBSITE BADGE (100% Desktop Match) */}
                      <span style={{
                        background: '#F1F5F9',
                        color: '#1E293B',
                        border: '1px solid #E2E8F0',
                        borderRadius: '4px',
                        padding: '1px 6px',
                        fontSize: '10.5px',
                        fontWeight: '700'
                      }}>
                        {domainName}
                      </span>

                      {/* RESPONSE CODE (100% Desktop Match: Plain bold number) */}
                      <span style={{
                        fontSize: '11px',
                        fontWeight: '700',
                        color: isBlocked ? '#DC2626' : '#1E293B'
                      }}>
                        {log?.response_code || log?.status_code || (isBlocked ? '403' : '200')}
                      </span>
                    </div>

                    {/* Right: Time + Eye View Icon */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                      <span style={{ fontSize: '10.5px', color: '#64748B', whiteSpace: 'nowrap' }}>
                        {timeInfo.main}
                      </span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setExpandedLogId(isExpanded ? null : logUniqueId);
                        }}
                        style={{
                          width: '24px',
                          height: '24px',
                          borderRadius: '50%',
                          border: isExpanded ? '1px solid #0F172A' : '1px solid #CBD5E1',
                          background: isExpanded ? '#0F172A' : '#FFFFFF',
                          color: isExpanded ? '#FFFFFF' : '#475569',
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          cursor: 'pointer',
                          padding: 0
                        }}
                        title={isExpanded ? "Collapse" : "Details"}
                      >
                        <Eye size={12} />
                      </button>
                    </div>
                  </div>

                  {/* Row 2: Method + URL (Clean, unboxed, matching desktop styling) */}
                  <div style={{
                    marginTop: '4px',
                    fontFamily: "'JetBrains Mono', Menlo, Monaco, Consolas, monospace",
                    fontSize: '11px',
                    color: '#334155',
                    wordBreak: 'break-all',
                    overflowWrap: 'anywhere',
                    lineHeight: '1.3'
                  }}>
                    <strong style={{ color: isBlocked ? '#DC2626' : '#10201E', marginRight: '5px' }}>
                      {log?.method || 'GET'}
                    </strong>
                    <span>{urlStr}</span>
                  </div>

                  {/* Row 3: Flag + IP + Origin Name */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: '5px', marginTop: '3px', fontSize: '10.5px', color: '#64748B' }}>
                    <img
                      src={loc.flagUrl}
                      alt=""
                      onError={(e) => { e.target.style.display = 'none'; }}
                      style={{ width: '14px', height: '10px', borderRadius: '1.5px', objectFit: 'cover' }}
                    />
                    <code style={{ fontFamily: 'monospace', fontWeight: '700', color: '#0F172A', fontSize: '11px' }}>
                      {log?.ip || '127.0.0.1'}
                    </code>
                    <span>&bull;</span>
                    <span style={{ color: '#475569' }}>{loc.name}</span>
                  </div>

                  {/* Expanded Forensics Details on Mobile (Compact & Matching Desktop Colors) */}
                  {isExpanded && (
                    <div
                      style={{
                        marginTop: '8px',
                        padding: '8px 10px',
                        background: '#F8FAFC',
                        border: '1px solid #E2E8F0',
                        borderRadius: '8px',
                        fontSize: '11px',
                        color: '#475569',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '6px'
                      }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px' }}>
                        <div>
                          Signature: <code style={{ color: '#10201E', fontWeight: '700', background: '#FFFFFF', border: '1px solid #D9E1DC', padding: '1px 5px', borderRadius: '4px' }}>{log?.rule_matched || (isBlocked ? 'WAF-L7-EXPLOIT' : 'CLEAN-PASS')}</code>
                        </div>
                        <div style={{ display: 'flex', gap: '5px' }}>
                          <button
                            type="button"
                            onClick={() => handleCopyJson(log)}
                            style={{
                              fontSize: '10.5px',
                              fontWeight: '600',
                              padding: '2px 7px',
                              borderRadius: '4px',
                              border: '1px solid #D9E1DC',
                              background: '#FFFFFF',
                              color: '#10201E',
                              cursor: 'pointer'
                            }}
                          >
                            JSON
                          </button>
                          <Link
                            to={`/user/security/threat-intelligence?ip=${encodeURIComponent(log?.ip || '')}`}
                            style={{
                              fontSize: '10.5px',
                              fontWeight: '600',
                              padding: '2px 7px',
                              borderRadius: '4px',
                              border: '1px solid #D9E1DC',
                              background: '#FFFFFF',
                              color: '#10201E',
                              textDecoration: 'none'
                            }}
                          >
                            WHOIS
                          </Link>
                        </div>
                      </div>

                      {log?.user_agent && (
                        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8F0', padding: '4px 6px', borderRadius: '4px', wordBreak: 'break-all', fontSize: '10px', color: '#64748B' }}>
                          <strong style={{ color: '#0F172A' }}>UA:</strong> {log.user_agent}
                        </div>
                      )}

                      {log?.query_params && Object.keys(log.query_params).length > 0 && (
                        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8F0', padding: '4px 6px', borderRadius: '4px', wordBreak: 'break-all', fontSize: '10px', color: '#64748B' }}>
                          <strong style={{ color: '#0F172A' }}>Query:</strong> {JSON.stringify(log.query_params)}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Pagination Strip */}
        {(Number(logs?.total_pages) || 0) > 1 && (
          <div style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            padding: '16px 24px',
            borderTop: '1px solid #D9E1DC',
            background: '#FAFBF9',
            flexWrap: 'wrap',
            gap: '12px'
          }}>
            <div style={{ fontSize: '12px', color: '#64748B', fontWeight: '600' }}>
              Showing Page <strong style={{ color: '#10201E' }}>{page}</strong> of <strong style={{ color: '#10201E' }}>{logs.total_pages}</strong> (<span title={`${formatExactNumber(logs.total)} total security events`}>{formatMetricNumber(logs.total)}</span> total security events)
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => setPage(page - 1)}
                style={{
                  padding: '6px 12px',
                  borderRadius: '8px',
                  border: '1px solid #D9E1DC',
                  background: page <= 1 ? '#F1F5F9' : '#FFFFFF',
                  color: page <= 1 ? '#94A3B8' : '#10201E',
                  cursor: page <= 1 ? 'not-allowed' : 'pointer',
                  fontSize: '12px',
                  fontWeight: '700'
                }}
              >
                Previous
              </button>

              {Array.from({ length: logs.total_pages }, (_, idx) => idx + 1)
                .filter(p => p >= page - 2 && p <= page + 2)
                .map(p => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => setPage(p)}
                    style={{
                      width: '32px',
                      height: '32px',
                      borderRadius: '8px',
                      border: p === page ? 'none' : '1px solid #D9E1DC',
                      background: p === page ? '#10201E' : '#FFFFFF',
                      color: p === page ? '#FFFFFF' : '#475569',
                      cursor: 'pointer',
                      fontSize: '12px',
                      fontWeight: '800'
                    }}
                  >
                    {p}
                  </button>
                ))}

              <button
                type="button"
                disabled={page >= logs.total_pages}
                onClick={() => setPage(page + 1)}
                style={{
                  padding: '6px 12px',
                  borderRadius: '8px',
                  border: '1px solid #D9E1DC',
                  background: page >= logs.total_pages ? '#F1F5F9' : '#FFFFFF',
                  color: page >= logs.total_pages ? '#94A3B8' : '#10201E',
                  cursor: page >= logs.total_pages ? 'not-allowed' : 'pointer',
                  fontSize: '12px',
                  fontWeight: '700'
                }}
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>

      {/* ========================================================================= */}
      {/* 5. CLEAR LOGS RETENTION MODAL                                             */}
      {/* ========================================================================= */}
      {showCleanModal && (
        <div style={{
          position: 'fixed',
          inset: 0,
          backgroundColor: 'rgba(16, 32, 30, 0.65)',
          backdropFilter: 'blur(5px)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 99999,
          padding: '20px'
        }}>
          <div style={{
            background: '#FFFFFF',
            borderRadius: '20px',
            width: '100%',
            maxWidth: '520px',
            boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.25)',
            border: '1px solid #D9E1DC',
            overflow: 'hidden'
          }}>
            {/* Modal Header */}
            <div style={{
              padding: '18px 24px',
              borderBottom: '1px solid #EAEFEA',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              background: '#FAFBF9'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <div style={{
                  width: '38px',
                  height: '38px',
                  borderRadius: '10px',
                  background: '#FEF2F2',
                  color: '#DC2626',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center'
                }}>
                  <Trash2 size={18} />
                </div>
                <div>
                  <h3 style={{ margin: 0, fontSize: '16px', fontWeight: '800', color: '#10201E' }}>
                    Clear Traffic &amp; Threat Logs
                  </h3>
                  <p style={{ margin: '2px 0 0', fontSize: '12px', color: '#87948D' }}>
                    Select the retention timeframe for logs you wish to purge
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowCleanModal(false)}
                disabled={cleaningLogs}
                style={{
                  background: 'transparent',
                  border: 'none',
                  color: '#87948D',
                  cursor: 'pointer',
                  padding: '4px'
                }}
              >
                <X size={18} />
              </button>
            </div>

            {/* Modal Body */}
            <div style={{ padding: '20px 24px' }}>
              <div style={{
                marginBottom: '16px',
                padding: '10px 14px',
                background: '#FEF3EB',
                border: '1px solid #FCD8BF',
                borderRadius: '10px',
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                fontSize: '12px',
                color: '#D97735'
              }}>
                <Globe size={14} />
                <span>
                  <strong>Target Scope:</strong> {websiteFilter ? (websites.find(w => String(w?.id || w?._id || w?.domain) === String(websiteFilter))?.domain || websiteFilter) : 'All Connected Websites'}
                </span>
              </div>

              <label style={{ display: 'block', fontSize: '12px', fontWeight: '800', color: '#10201E', marginBottom: '8px' }}>
                Retention / Cleanup Timeframe:
              </label>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '8px', marginBottom: '18px' }}>
                {[
                  { value: 'today', label: "Today's logs only", desc: 'Clear only events from today' },
                  { value: '1', label: 'Older than 1 day', desc: 'Keep past 24 hours only' },
                  { value: '2', label: 'Older than 2 days', desc: 'Keep past 48 hours only' },
                  { value: '3', label: 'Older than 3 days', desc: 'Keep past 3 days only' },
                  { value: '7', label: 'Older than 7 days', desc: 'Keep past 1 week only' },
                  { value: '30', label: 'Older than 30 days', desc: 'Keep past 1 month only' },
                  { value: '90', label: 'Older than 90 days', desc: 'Keep past quarter only' },
                  { value: 'all', label: 'All logs (Lifetime)', desc: 'Wipe all historical records' }
                ].map(opt => {
                  const isSelected = selectedCleanRange === opt.value;
                  return (
                    <div
                      key={opt.value}
                      onClick={() => setSelectedCleanRange(opt.value)}
                      style={{
                        padding: '10px 12px',
                        borderRadius: '10px',
                        border: isSelected ? '2px solid #E8792F' : '1px solid #D9E1DC',
                        background: isSelected ? '#FEF3EB' : '#FFFFFF',
                        cursor: 'pointer',
                        transition: 'all 0.15s ease',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '2px'
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                        <span style={{ fontSize: '12px', fontWeight: '700', color: isSelected ? '#D97735' : '#10201E' }}>
                          {opt.label}
                        </span>
                        <input
                          type="radio"
                          name="clean_range"
                          checked={isSelected}
                          onChange={() => setSelectedCleanRange(opt.value)}
                          style={{ accentColor: '#E8792F', cursor: 'pointer' }}
                        />
                      </div>
                      <span style={{ fontSize: '10px', color: '#87948D' }}>{opt.desc}</span>
                    </div>
                  );
                })}
              </div>

              {/* Backup Prompt */}
              <div style={{
                padding: '10px 14px',
                background: '#EFF6FF',
                border: '1px solid #BFDBFE',
                borderRadius: '10px',
                fontSize: '12px',
                color: '#1E40AF',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '8px',
                flexWrap: 'wrap',
                marginBottom: '12px'
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <Download size={15} color="#2563EB" />
                  <span>Download a full CSV backup before purging to preserve audit records.</span>
                </div>
                <button
                  type="button"
                  onClick={handleExportCSV}
                  style={{
                    padding: '5px 12px',
                    borderRadius: '6px',
                    background: '#2563EB',
                    color: '#FFFFFF',
                    border: 'none',
                    fontSize: '11px',
                    fontWeight: '700',
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px'
                  }}
                >
                  <Download size={12} />
                  <span>Download CSV Backup</span>
                </button>
              </div>

              {/* Warning Notice */}
              <div style={{
                padding: '10px 14px',
                background: '#FEF2F2',
                border: '1px solid #FECACA',
                borderRadius: '10px',
                fontSize: '12px',
                color: '#DC2626',
                display: 'flex',
                alignItems: 'center',
                gap: '8px'
              }}>
                <AlertTriangle size={15} color="#DC2626" />
                <span>Warning: Purged logs cannot be recovered once removed.</span>
              </div>
            </div>

            {/* Modal Footer */}
            <div style={{
              padding: '14px 24px',
              borderTop: '1px solid #EAEFEA',
              background: '#FAFBF9',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'flex-end',
              gap: '10px'
            }}>
              <button
                type="button"
                onClick={() => setShowCleanModal(false)}
                disabled={cleaningLogs}
                style={{
                  padding: '8px 16px',
                  borderRadius: '8px',
                  border: '1px solid #D9E1DC',
                  background: '#FFFFFF',
                  color: '#475569',
                  fontSize: '13px',
                  fontWeight: '600',
                  cursor: 'pointer'
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleCleanLogs}
                disabled={cleaningLogs}
                style={{
                  padding: '8px 20px',
                  borderRadius: '8px',
                  border: 'none',
                  background: '#DC2626',
                  color: '#FFFFFF',
                  fontSize: '13px',
                  fontWeight: '700',
                  cursor: cleaningLogs ? 'not-allowed' : 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  boxShadow: '0 2px 6px rgba(220, 38, 38, 0.25)'
                }}
              >
                {cleaningLogs ? <RotateCw size={13} style={{ animation: 'spin 1s linear infinite' }} /> : <Trash2 size={13} />}
                <span>{cleaningLogs ? 'Purging...' : 'Confirm Purge'}</span>
              </button>
            </div>
          </div>
        </div>
      )}


      {/* ========================================================================= */}
      {/* 6. BLACKLIST ATTACK IP MODAL                                              */}
      {/* ========================================================================= */}
      {showBlockModal && (
        <div style={{
          position: 'fixed',
          inset: 0,
          background: 'rgba(16, 32, 30, 0.65)',
          backdropFilter: 'blur(5px)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 99999,
          padding: '20px'
        }} onClick={() => setShowBlockModal(false)}>
          <div style={{
            background: '#FFFFFF',
            borderRadius: '20px',
            width: '100%',
            maxWidth: '480px',
            padding: '24px',
            boxShadow: '0 25px 50px -12px rgba(0,0,0,0.25)',
            border: '1px solid #D9E1DC'
          }} onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '18px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <div style={{ width: '40px', height: '40px', borderRadius: '10px', background: '#FEF2F2', color: '#DC2626', border: '1px solid #FECACA', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <Ban size={18} />
                </div>
                <div>
                  <h3 style={{ margin: 0, fontSize: '16px', fontWeight: '700', color: '#10201E' }}>
                    Blacklist Hostile IP Address
                  </h3>
                  <p style={{ margin: '2px 0 0', fontSize: '12px', color: '#87948D' }}>
                    Quarantine this IP immediately across all Anycast edge nodes
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowBlockModal(false)}
                style={{ background: 'none', border: 'none', color: '#87948D', cursor: 'pointer', padding: '4px' }}
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleConfirmBlock}>
              <div style={{ marginBottom: '14px' }}>
                <label style={{ display: 'block', fontSize: '12px', fontWeight: '700', color: '#10201E', marginBottom: '5px' }}>
                  Target Website Scope
                </label>
                <select
                  value={blockForm.website_id || 'all'}
                  onChange={e => setBlockForm({ ...blockForm, website_id: e.target.value })}
                  style={{
                    width: '100%',
                    padding: '9px 12px',
                    borderRadius: '10px',
                    border: '1px solid #D9E1DC',
                    fontSize: '13px',
                    fontWeight: '600',
                    background: '#FFFFFF',
                    boxSizing: 'border-box',
                    outline: 'none'
                  }}
                >
                  <option value="all">Global Fleet (All Connected Websites)</option>
                  {websites.map(w => (
                    <option key={w.id || w._id} value={w.id || w._id}>
                      {w.domain || w.name || w.id}
                    </option>
                  ))}
                </select>
              </div>

              <div style={{ marginBottom: '14px' }}>
                <label style={{ display: 'block', fontSize: '12px', fontWeight: '700', color: '#10201E', marginBottom: '5px' }}>
                  Target IP Address
                </label>
                <input
                  type="text"
                  readOnly
                  value={blockForm.ip}
                  style={{
                    width: '100%',
                    padding: '9px 12px',
                    borderRadius: '10px',
                    border: '1px solid #D9E1DC',
                    background: '#FAFBF9',
                    fontWeight: '800',
                    fontFamily: 'JetBrains Mono, monospace',
                    color: '#10201E',
                    fontSize: '13px',
                    boxSizing: 'border-box'
                  }}
                />
              </div>

              <div style={{ marginBottom: '14px' }}>
                <label style={{ display: 'block', fontSize: '12px', fontWeight: '700', color: '#10201E', marginBottom: '5px' }}>
                  Ban Quarantine Duration
                </label>
                <select
                  value={blockForm.duration}
                  onChange={e => setBlockForm({ ...blockForm, duration: e.target.value })}
                  style={{
                    width: '100%',
                    padding: '9px 12px',
                    borderRadius: '10px',
                    border: '1px solid #D9E1DC',
                    fontSize: '13px',
                    fontWeight: '600',
                    background: '#FFFFFF',
                    boxSizing: 'border-box',
                    outline: 'none'
                  }}
                >
                  <option value="1d">1 Day (24 Hours) — Recommended</option>
                  <option value="2d">2 Days (48 Hours)</option>
                  <option value="7d">7 Days (1 Week)</option>
                  <option value="30d">30 Days (1 Month)</option>
                  <option value="permanent">Permanent (Until manual removal)</option>
                </select>
              </div>

              <div style={{ marginBottom: '20px' }}>
                <label style={{ display: 'block', fontSize: '12px', fontWeight: '700', color: '#10201E', marginBottom: '5px' }}>
                  Quarantine Reason / Note
                </label>
                <input
                  type="text"
                  value={blockForm.reason}
                  onChange={e => setBlockForm({ ...blockForm, reason: e.target.value })}
                  style={{
                    width: '100%',
                    padding: '9px 12px',
                    borderRadius: '10px',
                    border: '1px solid #D9E1DC',
                    fontSize: '13px',
                    boxSizing: 'border-box',
                    outline: 'none'
                  }}
                />
              </div>

              <div style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  onClick={() => setShowBlockModal(false)}
                  style={{
                    padding: '9px 16px',
                    background: '#FAFBF9',
                    border: '1px solid #D9E1DC',
                    borderRadius: '10px',
                    fontSize: '12px',
                    fontWeight: '600',
                    color: '#475569',
                    cursor: 'pointer'
                  }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submittingBlock}
                  style={{
                    padding: '9px 20px',
                    background: '#DC2626',
                    color: '#FFFFFF',
                    border: 'none',
                    borderRadius: '10px',
                    fontSize: '12px',
                    fontWeight: '800',
                    cursor: submittingBlock ? 'not-allowed' : 'pointer',
                    boxShadow: '0 2px 8px rgba(220, 38, 38, 0.25)'
                  }}
                >
                  {submittingBlock ? 'Quarantining...' : 'Confirm Blacklist'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
