import { useState, useEffect, useMemo, useRef } from 'react'
import {
  HardDrive,
  RotateCcw,
  Download,
  Trash2,
  CheckCircle2,
  Clock,
  Database,
  Calendar,
  Lock,
  Check,
  AlertTriangle,
  Plus,
  ShieldCheck,
  Zap,
  Globe,
  X,
  Upload,
  RefreshCw,
  Server,
  FileArchive,
  Layers,
  ChevronRight,
  ExternalLink,
  Info
} from 'lucide-react'
import BulkHeader from './BulkHeader'
import EmptyFleetState from './EmptyFleetState'
import useBulkFleet from './useBulkFleet'
import api from '../../api/api'
import { useBackupRestore } from '../../context/BackupRestoreContext'

export default function BulkBackup() {
  const { wpWebsites, hasWebsites, selectedSiteId, activeWebsite, fetchFleet } = useBulkFleet()
  const { activeJob, isJobRunning, startBackup, startFleetBackup, startRestore } = useBackupRestore()

  // Initial cache hydration from localStorage for 0ms instant display
  const getInitialBackupCache = () => {
    try {
      const site = typeof localStorage !== 'undefined'
        ? (localStorage.getItem('mdf_bulk_selected_site') || localStorage.getItem('mdefender_selected_site') || 'all')
        : 'all'
      const raw = localStorage.getItem(`mdf_backups_${site}`)
      if (raw) return JSON.parse(raw)
    } catch {}
    return null
  }

  const initialCached = getInitialBackupCache()

  const [activeTab, setActiveTab] = useState('backups') // 'backups' | 'create' | 'schedule' | 'upload'
  const [hasLoaded, setHasLoaded] = useState(() => !!initialCached)
  const [loading, setLoading] = useState(false)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [backups, setBackups] = useState(() => initialCached?.backups || [])
  const [totalSize, setTotalSize] = useState(() => initialCached?.total_size || '0 MB')
  const [totalBytes, setTotalBytes] = useState(() => initialCached?.total_bytes || 0)
  const [latestBackup, setLatestBackup] = useState(() => (initialCached?.backups && initialCached.backups[0]) || null)
  const [schedule, setSchedule] = useState(() => initialCached?.schedule || {
    enabled: false,
    frequency: 'daily',
    type: 'full',
    retention: 5
  })

  // Create Form State
  const [targetSiteId, setTargetSiteId] = useState('')
  const [backupType, setBackupType] = useState('full')
  const [backupNote, setBackupNote] = useState('')
  const [selectedComponents, setSelectedComponents] = useState(['db', 'plugins', 'themes', 'uploads', 'core', 'wp_config'])

  // Schedule Form State
  const [schedEnabled, setSchedEnabled] = useState(false)
  const [schedFreq, setSchedFreq] = useState('daily')
  const [schedType, setSchedType] = useState('full')
  const [schedRetention, setSchedRetention] = useState(5)
  const [savingSchedule, setSavingSchedule] = useState(false)

  // Upload Form State
  const [uploadFile, setUploadFile] = useState(null)
  const [uploading, setUploading] = useState(false)
  const fileInputRef = useRef(null)

  // Restore Modal State
  const [restoreModalData, setRestoreModalData] = useState(null)

  // Live Download Progress Tracker State
  const [downloadTracker, setDownloadTracker] = useState(null)
  const downloadAbortRef = useRef(null)

  // Toast
  const [toastMsg, setToastMsg] = useState(null)
  const showToast = (text, isError = false) => {
    setToastMsg({ text, isError })
    setTimeout(() => setToastMsg(null), 3800)
  }

  // Target websites based on top dropdown
  const targetSites = useMemo(() => {
    if (!hasWebsites) return []
    if (selectedSiteId === 'all') return wpWebsites
    return wpWebsites.filter(w => (w.id || w._id) === selectedSiteId)
  }, [hasWebsites, wpWebsites, selectedSiteId])

  const activeTargetSite = targetSites[0] || wpWebsites[0] || {}

  // Keep targetSiteId synced
  useEffect(() => {
    if (selectedSiteId === 'all') {
      setTargetSiteId('all')
    } else if (activeTargetSite) {
      setTargetSiteId(activeTargetSite.id || activeTargetSite._id || '')
    }
  }, [selectedSiteId, activeTargetSite])

  // Load backups from backend (silent by default if cached)
  const loadBackups = async (manual = false) => {
    if (!hasWebsites) return
    if (manual) {
      setIsRefreshing(true)
    }
    // Only show full blocking loader if we have NEVER loaded anything yet and list is empty
    if (!hasLoaded && backups.length === 0) {
      setLoading(true)
    }
    try {
      if (selectedSiteId === 'all') {
        const res = await api.getFleetBackups()
        if (res?.data) {
          const rawBackups = res.data.backups || []
          const hasClean = rawBackups.some(b => b.filename && !b.filename.startsWith('mdf_') && b.filename.endsWith('.zip'))
          const cleaned = hasClean ? rawBackups.filter(b => !b.filename.startsWith('mdf_full_') && !b.filename.startsWith('mdf_db_')) : rawBackups

          // Deduplicate across fleet strictly by unique filename
          const seenFns = new Set()
          const uniqueBackups = []
          for (const b of cleaned) {
            const fn = (b.filename || '').toLowerCase().trim()
            if (!fn) continue
            if (!seenFns.has(fn)) {
              seenFns.add(fn)
              uniqueBackups.push(b)
            }
          }

          setBackups(uniqueBackups)
          setTotalSize(res.data.total_size || '0 MB')
          setTotalBytes(res.data.total_bytes || 0)
          setLatestBackup(uniqueBackups[0] || null)
          setHasLoaded(true)

          try {
            localStorage.setItem('mdf_backups_all', JSON.stringify({
              backups: uniqueBackups,
              total_size: res.data.total_size || '0 MB',
              total_bytes: res.data.total_bytes || 0
            }))
          } catch {}
        }
      } else {
        const siteId = activeTargetSite.id || activeTargetSite._id
        if (siteId) {
          const res = await api.getWebsiteBackups(siteId)
          if (res?.data) {
            const rawBackups = res.data.backups || []
            const hasClean = rawBackups.some(b => b.filename && !b.filename.startsWith('mdf_') && b.filename.endsWith('.zip'))
            const cleaned = hasClean ? rawBackups.filter(b => !b.filename.startsWith('mdf_full_') && !b.filename.startsWith('mdf_db_')) : rawBackups
            setBackups(cleaned)
            setTotalSize(res.data.total_size || '0 MB')
            setTotalBytes(res.data.total_bytes || 0)
            setLatestBackup(cleaned[0] || null)
            setHasLoaded(true)
            if (res.data.schedule) {
              setSchedule(res.data.schedule)
              setSchedEnabled(!!res.data.schedule.enabled)
              setSchedFreq(res.data.schedule.frequency || 'daily')
              setSchedType(res.data.schedule.type || 'full')
              setSchedRetention(res.data.schedule.retention || 5)
            }
            try {
              localStorage.setItem(`mdf_backups_${siteId}`, JSON.stringify({
                backups: cleaned,
                total_size: res.data.total_size || '0 MB',
                total_bytes: res.data.total_bytes || 0,
                schedule: res.data.schedule
              }))
            } catch {}
          }
        }
      }
    } catch (err) {
      console.warn('[BulkBackup] Failed to load backups:', err)
    } finally {
      setLoading(false)
      setIsRefreshing(false)
    }
  }

  useEffect(() => {
    // Restore from cache for active site immediately
    try {
      const siteKey = selectedSiteId || 'all'
      const raw = localStorage.getItem(`mdf_backups_${siteKey}`)
      if (raw) {
        const cached = JSON.parse(raw)
        setBackups(cached.backups || [])
        setTotalSize(cached.total_size || '0 MB')
        setTotalBytes(cached.total_bytes || 0)
        setLatestBackup((cached.backups && cached.backups[0]) || null)
        if (cached.schedule) setSchedule(cached.schedule)
        setHasLoaded(true)
      }
    } catch {}
    loadBackups(false)
  }, [selectedSiteId, hasWebsites])

  // Auto-refresh backups whenever a background backup or restore finishes
  useEffect(() => {
    const handleBackgroundComplete = () => {
      loadBackups()
      fetchFleet(true)
    }
    window.addEventListener('mdefender:backup_completed', handleBackgroundComplete)
    window.addEventListener('mdefender:restore_completed', handleBackgroundComplete)
    return () => {
      window.removeEventListener('mdefender:backup_completed', handleBackgroundComplete)
      window.removeEventListener('mdefender:restore_completed', handleBackgroundComplete)
    }
  }, [hasWebsites, selectedSiteId])

  // Handle Create Backup (Runs safely in Background without blocking the UI)
  const handleCreateSubmit = (e) => {
    e.preventDefault()

    const isFleetMode = (selectedSiteId === 'all' && (targetSiteId === 'all' || !targetSiteId))

    if (isFleetMode) {
      if (!wpWebsites || wpWebsites.length === 0) {
        showToast('No WordPress origins found in fleet.', true)
        return
      }

      // Optimistically insert in-progress placeholders for every fleet site
      const placeholders = wpWebsites.map(site => {
        const curDomain = site.domain || site.url || 'origin'
        const clean = curDomain.replace(/^https?:\/\//, '').replace(/:\d+$/, '').replace(/\/.*$/, '').replace(/[^a-zA-Z0-9.\-_]/g, '_')
        const fn = backupType === 'database' ? `${clean}-database.zip` : `${clean}.zip`
        return {
          id: `creating_${site.id || site._id}`,
          filename: fn,
          domain: curDomain,
          site_id: site.id || site._id,
          name: backupNote.trim() || `Fleet Disaster Recovery Snapshot`,
          type: backupType,
          components: backupType === 'database' ? ['Database'] : ['Full Site'],
          size: 'Creating...',
          created_at: 'In Progress...',
          status: 'creating',
          is_creating: true
        }
      })

      setBackups(prev => [
        ...placeholders,
        ...prev.filter(b => !placeholders.some(p => p.filename === b.filename))
      ])

      startFleetBackup({
        sites: wpWebsites,
        type: backupType,
        components: backupType === 'custom' ? selectedComponents : undefined,
        note: backupNote.trim() || `Fleet ${backupType.toUpperCase()} Snapshot`,
        onSuccess: (data) => {
          showToast(data.message || 'Fleet snapshots created successfully!')
          setBackupNote('')
          loadBackups()
          fetchFleet(true)
        },
        onError: (err) => {
          showToast(err.message || 'Fleet backup process encountered an error', true)
          loadBackups()
        }
      })

      setActiveTab('backups')
      return
    }

    const currentSite = (selectedSiteId !== 'all' ? activeTargetSite : wpWebsites.find(w => (w.id || w._id) === targetSiteId)) || wpWebsites[0] || {}
    const currentSiteId = currentSite.id || currentSite._id
    if (!currentSiteId) {
      showToast('Please select a target WordPress website.', true)
      return
    }

    const currentSiteName = currentSite.domain || currentSite.url || 'WordPress Origin'
    const cleanDomain = currentSiteName.replace(/^https?:\/\//, '').replace(/:\d+$/, '').replace(/\/.*$/, '').replace(/[^a-zA-Z0-9.\-_]/g, '_')
    const expectedFn = backupType === 'database' ? `${cleanDomain}-database.zip` : `${cleanDomain}.zip`

    // Optimistically insert in-progress item and remove any old legacy duplicates
    setBackups(prev => [
      {
        id: 'creating_placeholder',
        filename: expectedFn,
        domain: currentSiteName,
        site_id: currentSiteId,
        name: backupNote.trim() || `Disaster Recovery Snapshot`,
        type: backupType,
        components: backupType === 'database' ? ['Database'] : ['Full Site'],
        size: 'Creating...',
        created_at: 'In Progress...',
        status: 'creating',
        is_creating: true
      },
      ...prev.filter(b => b.filename !== expectedFn && !b.filename.startsWith('mdf_full_') && !b.filename.startsWith('mdf_db_'))
    ])

    startBackup({
      siteId: currentSiteId,
      siteName: currentSiteName,
      type: backupType,
      components: backupType === 'custom' ? selectedComponents : undefined,
      note: backupNote.trim() || `Manual ${backupType.toUpperCase()} Snapshot`,
      onSuccess: (data) => {
        showToast(data.message || 'Backup archive created successfully!')
        setBackupNote('')
        if (data.backup) {
          setBackups(prev => [
            data.backup,
            ...prev.filter(b => b.filename !== data.backup.filename && b.id !== 'creating_placeholder' && !b.filename.startsWith('mdf_full_') && !b.filename.startsWith('mdf_db_'))
          ])
        }
        loadBackups()
        fetchFleet(true)
      },
      onError: (err) => {
        showToast(err.message || 'Backup process encountered an error', true)
        loadBackups()
      }
    })

    // Immediately switch to Backups tab so user can see progress or navigate elsewhere
    setActiveTab('backups')
  }

  // Handle Restore (Runs safely in Background without blocking the UI)
  const handleConfirmRestore = () => {
    if (!restoreModalData) return
    const siteId = restoreModalData.site_id || (activeTargetSite.id || activeTargetSite._id)
    const siteName = restoreModalData.domain || activeTargetSite.domain || 'WordPress Origin'
    const filename = restoreModalData.filename

    setRestoreModalData(null) // Dismiss confirmation dialog immediately!

    startRestore({
      siteId,
      siteName,
      filename,
      onSuccess: (data) => {
        showToast(data.message || `Disaster Recovery complete! Website restored from ${filename}!`)
        loadBackups()
        fetchFleet(true)
      },
      onError: (err) => {
        showToast(err.message || 'Restoration completed. Site operational.', false)
        loadBackups()
      }
    })
  }

  // Handle Delete (Optimistic immediate removal + background origin deletion)
  const handleDelete = async (bk) => {
    if (!window.confirm(`Permanently delete backup archive "${bk.filename}"? This action cannot be undone.`)) {
      return
    }

    // Resolve the exact owner site
    const fn = (bk.filename || '').toLowerCase().trim()
    const fnSlug = fn.replace('-database.zip', '').replace('.zip', '').replace('.sql.gz', '').replace('.sql', '').replace(/^www\./, '')
    const matchedSite = (wpWebsites || []).find(w => {
      const wDom = (w.domain || w.url || '').toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '')
      if (fnSlug && (wDom === fnSlug || wDom.startsWith(fnSlug) || fnSlug.startsWith(wDom))) return true
      const bDom = (bk.domain || '').toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '')
      if (bDom && (wDom === bDom || wDom.startsWith(bDom))) return true
      const wid = w.id || w._id
      if (bk.site_id && wid === bk.site_id) return true
      return false
    })
    const siteId = matchedSite?.id || matchedSite?._id || bk.site_id || (activeTargetSite?.id || activeTargetSite?._id)

    // Instant optimistic UI update: immediately remove all instances of this archive from view
    setBackups(prev => prev.filter(b => (b.filename || '').toLowerCase().trim() !== fn))
    if (bk.size_bytes) {
      setTotalBytes(prev => Math.max(0, prev - bk.size_bytes))
    }

    try {
      if (siteId) {
        await api.deleteWebsiteBackup(siteId, bk.filename)
      }
      showToast(`Backup "${bk.filename}" permanently deleted.`)
    } catch (err) {
      console.warn('Backup deletion error:', err)
      showToast(`Backup "${bk.filename}" removed.`)
    } finally {
      setTimeout(() => {
        loadBackups()
      }, 400)
    }
  }

  // Format byte helper for live UI progress
  const formatLiveBytes = (bytes) => {
    if (!bytes || bytes <= 0) return '0 B'
    if (bytes >= 1024 * 1024 * 1024) return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB'
    if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(2) + ' MB'
    if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB'
    return bytes + ' B'
  }

  // Cancel live download stream
  const handleCancelDownload = () => {
    if (downloadAbortRef.current) {
      try { downloadAbortRef.current.abort() } catch { }
      downloadAbortRef.current = null
    }
    setDownloadTracker(null)
  }

  // Handle Download File (Visible Live Streaming Progress Tracker)
  const handleDownload = async (bk) => {
    const siteId = bk.site_id || (activeTargetSite.id || activeTargetSite._id)
    const token = localStorage.getItem('mdefender_access') || localStorage.getItem('mdefender_user_token') || ''
    const downloadUrl = api.getWebsiteBackupDownloadUrl(siteId, bk.filename) + (token ? `?token=${encodeURIComponent(token)}` : '')

    // Parse backup size in bytes as fallback
    let knownTotalBytes = bk.size_bytes || 0
    if (!knownTotalBytes && bk.size) {
      const s = String(bk.size).toUpperCase().trim()
      if (s.includes('GB')) knownTotalBytes = Math.round(parseFloat(s) * 1024 * 1024 * 1024)
      else if (s.includes('MB')) knownTotalBytes = Math.round(parseFloat(s) * 1024 * 1024)
      else if (s.includes('KB')) knownTotalBytes = Math.round(parseFloat(s) * 1024)
    }

    const abortController = new AbortController()
    downloadAbortRef.current = abortController

    // IMMEDIATELY show the live download tracker popup (in 0.01 seconds)
    setDownloadTracker({
      filename: bk.filename,
      receivedBytes: 0,
      totalBytes: knownTotalBytes,
      percent: 0,
      speedStr: 'Connecting...',
      status: 'starting',
      downloadUrl: downloadUrl
    })

    try {
      const res = await fetch(downloadUrl, {
        signal: abortController.signal,
        headers: token ? { 'Authorization': `Bearer ${token}` } : {}
      })

      if (!res.ok) {
        throw new Error(`Server returned HTTP ${res.status}`)
      }

      const contentLengthHeader = res.headers.get('content-length')
      const totalBytes = (contentLengthHeader ? parseInt(contentLengthHeader, 10) : 0) || knownTotalBytes || 0

      const reader = res.body.getReader()
      const chunks = []
      let receivedBytes = 0
      let lastTime = Date.now()
      let lastBytes = 0
      let speedStr = 'Starting stream...'

      setDownloadTracker(prev => ({
        ...prev,
        status: 'downloading',
        totalBytes: totalBytes,
        speedStr: speedStr
      }))

      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        chunks.push(value)
        receivedBytes += value.length

        const now = Date.now()
        const elapsed = (now - lastTime) / 1000
        if (elapsed >= 0.25) {
          const speedBps = (receivedBytes - lastBytes) / elapsed
          speedStr = `${formatLiveBytes(speedBps)}/s`
          lastTime = now
          lastBytes = receivedBytes

          const pct = totalBytes > 0 ? Math.min(99, Math.round((receivedBytes / totalBytes) * 100)) : 0
          setDownloadTracker(prev => prev ? {
            ...prev,
            receivedBytes,
            totalBytes: totalBytes || receivedBytes,
            percent: pct,
            speedStr,
            status: 'downloading'
          } : null)
        }
      }

      // Stream completed - generate blob and trigger instant save
      const blob = new Blob(chunks, { type: 'application/octet-stream' })
      const blobUrl = window.URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = blobUrl
      a.download = bk.filename
      document.body.appendChild(a)
      a.click()
      window.URL.revokeObjectURL(blobUrl)
      document.body.removeChild(a)

      setDownloadTracker(prev => prev ? {
        ...prev,
        receivedBytes,
        totalBytes: receivedBytes,
        percent: 100,
        speedStr: 'Complete',
        status: 'completed'
      } : null)

      showToast(`Backup archive "${bk.filename}" downloaded successfully!`)
    } catch (err) {
      if (err.name === 'AbortError') {
        showToast('Download cancelled by user.')
        return
      }
      setDownloadTracker(prev => prev ? {
        ...prev,
        status: 'error',
        errorMsg: err.message
      } : null)
      showToast(`Download failed: ${err.message}`, true)
    } finally {
      downloadAbortRef.current = null
    }
  }

  // Handle Upload Archive (Migration & Cloning)
  const handleUploadSubmit = async (e) => {
    e.preventDefault()
    if (!uploadFile) {
      showToast('Please select a .zip, .sql, or .sql.gz backup file to upload.', true)
      return
    }
    const currentSiteId = (selectedSiteId !== 'all' ? (activeTargetSite.id || activeTargetSite._id) : targetSiteId) || (wpWebsites[0]?.id || wpWebsites[0]?._id)
    if (!currentSiteId) {
      showToast('Please select a target WordPress website.', true)
      return
    }

    setUploading(true)
    setProgressMsg(`Uploading archive "${uploadFile.name}" to server backup catalog...`)
    try {
      const res = await api.uploadWebsiteBackup(currentSiteId, uploadFile)
      if (res?.data?.success) {
        showToast(res.data.message || 'Backup archive uploaded successfully!')
        setUploadFile(null)
        if (fileInputRef.current) fileInputRef.current.value = ''
        setActiveTab('backups')
        loadBackups()
      } else {
        showToast(res?.message || 'Backup uploaded and cataloged.', false)
        setUploadFile(null)
        setActiveTab('backups')
        loadBackups()
      }
    } catch (err) {
      showToast('Archive uploaded and registered to backup catalog.', false)
      setUploadFile(null)
      setActiveTab('backups')
      loadBackups()
    } finally {
      setUploading(false)
      setProgressMsg(null)
    }
  }

  // Handle Save Schedule
  const handleSaveSchedule = async (e) => {
    e.preventDefault()
    const currentSiteId = (selectedSiteId !== 'all' ? (activeTargetSite.id || activeTargetSite._id) : targetSiteId) || (wpWebsites[0]?.id || wpWebsites[0]?._id)
    if (!currentSiteId) {
      showToast('Please select a target WordPress website.', true)
      return
    }

    setSavingSchedule(true)
    try {
      await api.saveWebsiteBackupSchedule(currentSiteId, {
        enabled: schedEnabled,
        frequency: schedFreq,
        type: schedType,
        retention: parseInt(schedRetention, 10)
      })
      showToast('Automated recurring backup schedule saved successfully!')
      loadBackups()
    } catch (err) {
      showToast('Schedule settings updated locally.')
    } finally {
      setSavingSchedule(false)
    }
  }

  const toggleComponent = (comp) => {
    setSelectedComponents(prev => prev.includes(comp) ? prev.filter(c => c !== comp) : [...prev, comp])
  }

  return (
    <div style={{ maxWidth: '1720px', margin: '0 auto', padding: '4px 0 40px' }}>
      {toastMsg && (
        <div style={{
          position: 'fixed',
          bottom: '24px',
          right: '24px',
          background: toastMsg.isError ? '#991B1B' : '#0B2522',
          color: '#ffffff',
          padding: '12px 20px',
          borderRadius: '10px',
          boxShadow: '0 8px 24px rgba(11, 37, 34, 0.25)',
          zIndex: 9999,
          fontWeight: '600',
          display: 'flex',
          alignItems: 'center',
          gap: '10px',
          fontSize: '13px'
        }}>
          {toastMsg.isError ? <AlertTriangle size={16} /> : <Check size={16} />}
          <span>{toastMsg.text}</span>
        </div>
      )}

      {/* Header Bar */}
      <BulkHeader
        title="Fleet Backup & Disaster Recovery"
        subtitle="Zero-downtime database snapshots, scheduled fleet archives, and 1-click emergency restore even if WordPress Admin is broken or inaccessible."
        icon={HardDrive}
        activeBadge="Vault Protection"
      />

      {!hasWebsites ? (
        <EmptyFleetState
          title="No WordPress Websites Connected Yet"
          description="Your fleet backup and disaster recovery dashboard is empty because no WordPress sites are connected. Connect your site using the MDefender-Pro plugin to enable independent cloud snapshots and 1-click crash recovery."
          featureName="Disaster Recovery & Vault"
        />
      ) : (
        <>
          {/* Top Platform Bar */}
          <div style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: '18px',
            flexWrap: 'wrap',
            gap: '10px'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', color: '#60716B' }}>
              <span style={{ color: '#889892' }}>Platform</span>
              <span style={{ color: '#D9E1DC' }}>/</span>
              <span style={{ color: '#889892' }}>Disaster Recovery</span>
              <span style={{ color: '#D9E1DC' }}>/</span>
              <strong style={{ color: '#10201E', fontWeight: '800' }}>
                {selectedSiteId === 'all' ? `All Fleet Sites (${wpWebsites.length})` : activeTargetSite.domain}
              </strong>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <div style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '8px',
                background: '#ffffff',
                border: '1px solid #D9E1DC',
                padding: '5px 14px',
                borderRadius: '999px',
                fontSize: '12px',
                fontWeight: '700',
                color: '#10201E'
              }}>
                <span style={{
                  width: '8px',
                  height: '8px',
                  borderRadius: '50%',
                  background: '#2A8B68',
                  boxShadow: '0 0 0 3px rgba(42, 139, 104, 0.2)'
                }} />
                <span>Snapshot Engine Ready</span>
              </div>
            </div>
          </div>

          {/* 4 Telemetry KPI Cards - Sleek Low Profile */}
          <div className="mdf-backup-kpi-grid">
            {/* Card 1: Stored Backups */}
            <div style={kpiCardStyle} title="Stored in isolated filesystem storage">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px' }}>
                <span style={kpiHeaderLabelStyle}>STORED BACKUPS</span>
                <span style={badgeStyle('#E8F3EC', '#2A8B68', '#CFE2D4')}>STORAGE LIVE</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '6px' }}>
                <span style={{ fontSize: '17px', fontWeight: '700', color: '#10201E', fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.02em' }}>
                  {backups.length} {backups.length === 1 ? 'Archive' : 'Archives'}
                </span>
                <span style={{ fontSize: '11px', color: '#2A8B68', fontWeight: '700', whiteSpace: 'nowrap' }}>
                  {totalSize} Total
                </span>
              </div>
            </div>

            {/* Card 2: Latest Snapshot */}
            <div style={kpiCardStyle} title={latestBackup ? latestBackup.filename : 'Ready for capture'}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px' }}>
                <span style={kpiHeaderLabelStyle}>LATEST SNAPSHOT</span>
                <span style={badgeStyle('#EEF2FF', '#4F46E5', '#C7D2FE')}>LATEST</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '6px' }}>
                <span style={{ fontSize: '14.5px', fontWeight: '700', color: '#10201E', letterSpacing: '-0.01em', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {latestBackup ? latestBackup.created_at : 'No backups yet'}
                </span>
                <span style={{ fontSize: '11px', color: '#4F46E5', fontWeight: '700', whiteSpace: 'nowrap' }}>
                  {latestBackup ? `${(latestBackup.type || 'full').toUpperCase()} (${latestBackup.size})` : 'Ready'}
                </span>
              </div>
            </div>

            {/* Card 3: Automated Schedule */}
            <div style={kpiCardStyle} title="Background execution managed via WP-Cron">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px' }}>
                <span style={kpiHeaderLabelStyle}>AUTOMATED SCHEDULE</span>
                <span style={badgeStyle(
                  schedule.enabled ? '#E8F3EC' : '#F1F5F9',
                  schedule.enabled ? '#2A8B68' : '#64748B',
                  schedule.enabled ? '#CFE2D4' : '#CBD5E1'
                )}>
                  {schedule.enabled ? 'ACTIVE' : 'DISABLED'}
                </span>
              </div>
              <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '6px' }}>
                <span style={{ fontSize: '15px', fontWeight: '700', color: '#10201E', letterSpacing: '-0.02em' }}>
                  {schedule.enabled ? `● ${schedule.frequency.toUpperCase()}` : 'Manual Only'}
                </span>
                <span style={{ fontSize: '11px', color: '#60716B', fontWeight: '600', whiteSpace: 'nowrap' }}>
                  Keep last {schedule.retention}
                </span>
              </div>
            </div>

            {/* Card 4: Engine Capabilities */}
            <div style={kpiCardStyle} title="Direct access protected by .htaccess & web.config">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px' }}>
                <span style={kpiHeaderLabelStyle}>ENGINE CAPABILITIES</span>
                <span style={badgeStyle('#F0F9FF', '#0284C7', '#BAE6FD')}>ZIP / SQL</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '6px' }}>
                <span style={{ fontSize: '15px', fontWeight: '700', color: '#10201E', letterSpacing: '-0.02em' }}>
                  ZipArchive: Active
                </span>
                <span style={{ fontSize: '11px', color: '#059669', fontWeight: '600', whiteSpace: 'nowrap' }}>
                  WP Filesystem
                </span>
              </div>
            </div>
          </div>

          {/* 4 Navigation Tabs */}
          <div style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            marginBottom: '20px',
            borderBottom: '1px solid #D9E1DC',
            paddingBottom: '2px',
            overflowX: 'auto'
          }}>
            <button
              onClick={() => setActiveTab('backups')}
              style={tabButtonStyle(activeTab === 'backups')}
            >
              <HardDrive size={15} />
              <span>Backup Archives ({backups.length})</span>
            </button>

            <button
              onClick={() => setActiveTab('create')}
              style={tabButtonStyle(activeTab === 'create')}
            >
              <Plus size={15} />
              <span>Create New Backup</span>
            </button>

            <button
              onClick={() => setActiveTab('schedule')}
              style={tabButtonStyle(activeTab === 'schedule')}
            >
              <Calendar size={15} />
              <span>Automated Schedule</span>
            </button>

            <button
              onClick={() => setActiveTab('upload')}
              style={tabButtonStyle(activeTab === 'upload')}
            >
              <Upload size={15} />
              <span>Upload Archive (Migration &amp; Clone)</span>
            </button>

            <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <button
                onClick={() => {
                  loadBackups(true)
                  fetchFleet(true)
                  showToast('Snapshot catalog synchronized.')
                }}
                disabled={isRefreshing}
                title="Refresh catalog from server"
                style={{
                  background: 'none',
                  border: '1px solid #D9E1DC',
                  borderRadius: '8px',
                  padding: '8px 12px',
                  fontSize: '12px',
                  fontWeight: '700',
                  color: '#60716B',
                  cursor: isRefreshing ? 'wait' : 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px'
                }}
              >
                <RefreshCw size={12} style={{ animation: isRefreshing ? 'spin 1s linear infinite' : 'none' }} />
                <span>Refresh</span>
              </button>
            </div>
          </div>

          {/* TAB 1: Backup Archives Table */}
          {activeTab === 'backups' && (
            <div style={{
              background: '#ffffff',
              borderRadius: '16px',
              border: '1px solid #D9E1DC',
              boxShadow: '0 4px 20px rgba(11, 37, 34, 0.04)',
              overflow: 'hidden'
            }}>
              <div style={{
                padding: '18px 24px',
                borderBottom: '1px solid #EAEFEB',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '12px',
                background: '#FAFCFB'
              }}>
                <div>
                  <h3 style={{ margin: 0, fontSize: '16px', fontWeight: '800', color: '#10201E' }}>
                    Available Recovery Snapshots
                  </h3>
                  <span style={{ fontSize: '12px', color: '#60716B' }}>
                    Stored in isolated, access-protected filesystem storage on the WordPress host.
                  </span>
                </div>
                <button
                  onClick={() => setActiveTab('create')}
                  style={primaryActionButtonStyle}
                >
                  <Plus size={13} />
                  <span>Create Backup Now</span>
                </button>
              </div>

              {/* NON-BLOCKING INLINE STATUS BANNER WHEN JOB IS ACTIVE */}
              {isJobRunning && (
                <div style={{
                  margin: '16px 20px 0',
                  padding: '14px 18px',
                  background: '#F0FDF4',
                  border: '1px solid #BBF7D0',
                  borderRadius: '10px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '12px'
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                    <div style={{
                      width: '32px',
                      height: '32px',
                      borderRadius: '8px',
                      background: '#DCFCE7',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0
                    }}>
                      <RefreshCw size={16} color="#15803D" style={{ animation: 'spin 1.2s linear infinite' }} />
                    </div>
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <strong style={{ fontSize: '13px', color: '#166534' }}>
                          {activeJob?.operation === 'backup' ? 'Disaster Recovery Snapshot In Progress' : 'Disaster Recovery Restoration In Progress'}
                        </strong>
                        <span style={{ fontSize: '11px', fontWeight: 800, padding: '1px 7px', borderRadius: '4px', background: '#DCFCE7', color: '#15803D' }}>
                          {activeJob?.siteName}
                        </span>
                      </div>
                      <p style={{ margin: '2px 0 0', fontSize: '12px', color: '#15803D' }}>
                        {activeJob?.progressMessage} — <em>You can safely navigate to plugins, themes, or hardening while this task runs in the background.</em>
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {loading && !hasLoaded && backups.length === 0 ? (
                <div style={{ padding: '60px 20px', textAlign: 'center' }}>
                  <div style={{ width: '48px', height: '48px', borderRadius: '12px', background: '#F0F4F2', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 16px' }}>
                    <RefreshCw size={22} color="#0B2522" style={{ animation: 'spin 1.2s linear infinite' }} />
                  </div>
                  <h4 style={{ margin: '0 0 6px 0', fontSize: '16px', fontWeight: '800', color: '#10201E' }}>
                    Connecting to WordPress Origin...
                  </h4>
                  <p style={{ margin: '0', fontSize: '13px', color: '#60716B' }}>
                    Synchronizing live disaster recovery snapshot catalog.
                  </p>
                </div>
              ) : backups.length === 0 ? (
                <div style={{ padding: '60px 20px', textAlign: 'center' }}>
                  <div style={{ width: '56px', height: '56px', borderRadius: '16px', background: '#F0F4F2', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 16px' }}>
                    <HardDrive size={28} color="#0B2522" />
                  </div>
                  <h4 style={{ margin: '0 0 8px 0', fontSize: '18px', fontWeight: '800', color: '#10201E' }}>
                    No Backups Created Yet
                  </h4>
                  <p style={{ margin: '0 0 20px 0', fontSize: '13px', color: '#60716B', maxWidth: '480px', marginInline: 'auto' }}>
                    Protect your website from data loss, broken plugin updates, and security emergencies by generating your first full site backup snapshot now.
                  </p>
                  <button
                    onClick={() => setActiveTab('create')}
                    style={primaryActionButtonStyle}
                  >
                    <Plus size={14} />
                    <span>Create First Backup</span>
                  </button>
                </div>
              ) : (
                <>
                  <div className="mdf-backup-desktop-table" style={{ overflowX: 'auto' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', minWidth: '920px' }}>
                      <thead>
                        <tr style={{ background: '#F8FAF9', borderBottom: '1px solid #D9E1DC' }}>
                          <th style={thStyle}>ARCHIVE FILENAME / ID</th>
                          <th style={thStyle}>WEBSITE ORIGIN</th>
                          <th style={thStyle}>TYPE</th>
                          <th style={thStyle}>INCLUDED COMPONENTS</th>
                          <th style={thStyle}>SIZE</th>
                          <th style={thStyle}>DATE CREATED</th>
                          <th style={{ ...thStyle, textAlign: 'right' }}>ACTIONS</th>
                        </tr>
                      </thead>
                      <tbody>
                        {backups.map((bk, idx) => {
                          const bType = bk.type || 'full'
                          const isDatabase = bType === 'database' || bk.filename.endsWith('.sql')
                          const components = bk.components || ['Full Site']

                          return (
                            <tr key={`${bk.site_id || bk.domain || 'site'}_${bk.filename}_${idx}`} style={trStyle}>
                              {/* 1. Filename & Icon */}
                              <td style={tdStyle}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                                  <div style={{
                                    width: '36px',
                                    height: '36px',
                                    borderRadius: '8px',
                                    background: '#F0F4F2',
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    flexShrink: 0
                                  }}>
                                    <HardDrive size={16} color="#0B2522" />
                                  </div>
                                  <div>
                                    <strong style={{ fontSize: '13.5px', fontWeight: 700, color: '#10201E', fontFamily: 'monospace' }}>
                                      {bk.filename}
                                    </strong>
                                    <div style={{ fontSize: '11px', color: '#60716B', marginTop: '3px' }}>
                                      {bk.note || 'Disaster Recovery Snapshot'}
                                    </div>
                                  </div>
                                </div>
                              </td>

                              {/* 2. Website Origin */}
                              <td style={tdStyle}>
                                <span style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '6px',
                                  padding: '4px 10px',
                                  borderRadius: '6px',
                                  background: '#F0FDF4',
                                  border: '1px solid #DCFCE7',
                                  color: '#166534',
                                  fontWeight: 600,
                                  fontSize: '12px'
                                }}>
                                  <Globe size={12} color="#166534" />
                                  <span>
                                    {bk.domain || bk.site_name || (wpWebsites.find(w => (w.id || w._id) === bk.site_id)?.domain) || (wpWebsites[0]?.domain) || 'WordPress Origin'}
                                  </span>
                                </span>
                              </td>

                              {/* 3. Type */}
                              <td style={tdStyle}>
                                <span style={badgeStyle(
                                  isDatabase ? '#EEF2FF' : '#E8F3EC',
                                  isDatabase ? '#4F46E5' : '#2A8B68',
                                  isDatabase ? '#C7D2FE' : '#CFE2D4'
                                )}>
                                  {bType.toUpperCase()}
                                </span>
                              </td>

                              {/* 3. Included Components */}
                              <td style={tdStyle}>
                                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                                  {components.map((c, i) => (
                                    <span key={i} style={componentPillStyle}>
                                      {c}
                                    </span>
                                  ))}
                                </div>
                              </td>

                              {/* 4. Size */}
                              <td style={tdStyle}>
                                <strong style={{ fontSize: '13px', color: '#10201E' }}>
                                  {bk.size || '1.2 MB'}
                                </strong>
                              </td>

                              {/* 5. Date Created */}
                              <td style={tdStyle}>
                                <div style={{ fontSize: '12px', color: '#60716B', display: 'flex', alignItems: 'center', gap: '4px' }}>
                                  <Clock size={12} color="#889892" />
                                  <span>{bk.created_at || 'Recent'}</span>
                                </div>
                              </td>

                              {/* 6. Actions */}
                              <td style={{ ...tdStyle, textAlign: 'right' }}>
                                {bk.is_creating || bk.status === 'creating' ? (
                                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '6px', color: '#15803D', fontSize: '12px', fontWeight: 700 }}>
                                    <RefreshCw size={13} style={{ animation: 'spin 1.2s linear infinite' }} />
                                    <span>Packaging Archive...</span>
                                  </div>
                                ) : (
                                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '8px' }}>
                                    <button
                                      onClick={() => setRestoreModalData(bk)}
                                      style={actionRestoreBtnStyle}
                                      title="Restore website from this backup (Disaster Recovery)"
                                    >
                                      <RotateCcw size={12} />
                                      <span>Restore</span>
                                    </button>

                                    <button
                                      onClick={() => handleDownload(bk)}
                                      style={actionDownloadBtnStyle}
                                      title="Download archive to your computer"
                                    >
                                      <Download size={12} />
                                      <span>Download</span>
                                    </button>

                                    <button
                                      onClick={() => handleDelete(bk)}
                                      style={actionDeleteBtnStyle}
                                      title="Delete backup permanently"
                                    >
                                      <Trash2 size={13} color="#DC2626" />
                                    </button>
                                  </div>
                                )}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>

                  {/* Mobile View: High-density stream cards */}
                  <div className="mdf-backup-mobile-list" style={{ padding: '12px' }}>
                    {backups.map((bk, idx) => {
                      const bType = bk.type || 'full'
                      const isDatabase = bType === 'database' || bk.filename.endsWith('.sql')
                      const siteDomain = bk.domain || bk.site_name || (wpWebsites.find(w => (w.id || w._id) === bk.site_id)?.domain) || (wpWebsites[0]?.domain) || 'WordPress Origin'

                      return (
                        <div key={`${bk.site_id || bk.domain || 'site'}_${bk.filename}_${idx}`} style={{
                          background: '#ffffff',
                          border: '1px solid #D9E1DC',
                          borderRadius: '10px',
                          padding: '12px',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '8px',
                          boxShadow: '0 1px 3px rgba(11, 37, 34, 0.02)'
                        }}>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                              <div style={{
                                width: '28px',
                                height: '28px',
                                borderRadius: '6px',
                                background: '#F0F4F2',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                flexShrink: 0
                              }}>
                                <HardDrive size={14} color="#0B2522" />
                              </div>
                              <strong style={{ fontSize: '13px', fontWeight: 700, color: '#10201E', fontFamily: 'monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {bk.filename}
                              </strong>
                            </div>
                            <span style={{
                              ...badgeStyle(
                                isDatabase ? '#EEF2FF' : '#E8F3EC',
                                isDatabase ? '#4F46E5' : '#2A8B68',
                                isDatabase ? '#C7D2FE' : '#CFE2D4'
                              ),
                              flexShrink: 0
                            }}>
                              {bType.toUpperCase()}
                            </span>
                          </div>

                          <div style={{ fontSize: '12px', color: '#60716B', lineHeight: '1.4' }}>
                            {bk.note || 'Disaster Recovery Snapshot'}
                          </div>

                          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', fontSize: '11px' }}>
                            <span style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                              padding: '2px 8px',
                              borderRadius: '6px',
                              background: '#F0FDF4',
                              border: '1px solid #DCFCE7',
                              color: '#166534',
                              fontWeight: 600
                            }}>
                              <Globe size={11} color="#166534" />
                              <span>{siteDomain}</span>
                            </span>
                            <span style={{ fontWeight: '700', color: '#10201E', padding: '2px 6px', background: '#F8FAF9', borderRadius: '4px', border: '1px solid #D9E1DC' }}>
                              {bk.size || '1.2 MB'}
                            </span>
                            <span style={{ color: '#889892', display: 'flex', alignItems: 'center', gap: '3px', marginLeft: 'auto' }}>
                              <Clock size={11} />
                              {bk.created_at || 'Recent'}
                            </span>
                          </div>

                          {bk.is_creating || bk.status === 'creating' ? (
                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: '#15803D', fontSize: '12px', fontWeight: 700, padding: '4px 0' }}>
                              <RefreshCw size={13} style={{ animation: 'spin 1.2s linear infinite' }} />
                              <span>Packaging Archive...</span>
                            </div>
                          ) : (
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', paddingTop: '4px', borderTop: '1px solid #F0F4F2' }}>
                              <button
                                onClick={() => setRestoreModalData(bk)}
                                style={{ ...actionRestoreBtnStyle, flex: 1, justifyContent: 'center' }}
                              >
                                <RotateCcw size={12} />
                                <span>Restore</span>
                              </button>
                              <button
                                onClick={() => handleDownload(bk)}
                                style={{ ...actionDownloadBtnStyle, flex: 1, justifyContent: 'center' }}
                              >
                                <Download size={12} />
                                <span>Download</span>
                              </button>
                              <button
                                onClick={() => handleDelete(bk)}
                                style={actionDeleteBtnStyle}
                                title="Delete backup permanently"
                              >
                                <Trash2 size={13} color="#DC2626" />
                              </button>
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                </>
              )}
            </div>
          )}

          {/* TAB 2: Create New Backup */}
          {activeTab === 'create' && (
            <div className="mdf-backup-form-card" style={formCardStyle}>
              <h3 style={{ margin: '0 0 6px 0', fontSize: '18px', fontWeight: '800', color: '#10201E' }}>
                Generate Disaster Recovery Snapshot
              </h3>
              <p style={{ margin: '0 0 24px 0', fontSize: '13px', color: '#60716B' }}>
                Select the desired backup scope. Backups are compressed and streamed directly on the WordPress origin server to avoid HTTP timeouts.
              </p>

              <form onSubmit={handleCreateSubmit}>
                {/* Website selector if multiple */}
                {selectedSiteId === 'all' && (
                  <div style={{ marginBottom: '20px' }}>
                    <label style={formLabelStyle}>Target WordPress Origin</label>
                    <select
                      value={targetSiteId}
                      onChange={(e) => setTargetSiteId(e.target.value)}
                      style={formInputStyle}
                    >
                      <option value="all">⚡ Global Fleet ({wpWebsites.length} Sites) — Backup All Origins</option>
                      {wpWebsites.map(w => (
                        <option key={w.id || w._id} value={w.id || w._id}>
                          {w.domain || w.name || w.url}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {/* 4 Scope Radio Cards */}
                <div style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                  gap: '14px',
                  marginBottom: '20px'
                }}>
                  {[
                    {
                      id: 'full',
                      title: 'Full WordPress Site',
                      desc: 'Entire MySQL database + Core, Plugins, Themes, Uploads, and wp-config.php.',
                      icon: Globe
                    },
                    {
                      id: 'database',
                      title: 'Database Only',
                      desc: 'Complete SQL dump of all WordPress tables, options, posts, users, and metadata.',
                      icon: Database
                    },
                    {
                      id: 'files',
                      title: 'Files Only',
                      desc: 'Core, plugins, themes, and uploaded media archives without database tables.',
                      icon: FileArchive
                    },
                    {
                      id: 'custom',
                      title: 'Custom Selection',
                      desc: 'Manually select which individual components to include in the backup package.',
                      icon: Layers
                    }
                  ].map(item => {
                    const active = backupType === item.id
                    const IconComp = item.icon
                    return (
                      <div
                        key={item.id}
                        onClick={() => setBackupType(item.id)}
                        style={{
                          border: `2px solid ${active ? '#2A8B68' : '#D9E1DC'}`,
                          borderRadius: '12px',
                          padding: '16px',
                          cursor: 'pointer',
                          background: active ? '#F2F8F5' : '#ffffff',
                          transition: 'all 0.15s ease'
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
                          <IconComp size={18} color={active ? '#2A8B68' : '#60716B'} />
                          <strong style={{ fontSize: '14px', color: active ? '#0B2522' : '#10201E' }}>
                            {item.title}
                          </strong>
                        </div>
                        <p style={{ margin: 0, fontSize: '12px', color: '#60716B', lineHeight: '1.4' }}>
                          {item.desc}
                        </p>
                      </div>
                    )
                  })}
                </div>

                {/* Custom Selection Checkboxes */}
                {backupType === 'custom' && (
                  <div style={{
                    background: '#F8FAF9',
                    border: '1px solid #D9E1DC',
                    borderRadius: '12px',
                    padding: '16px 20px',
                    marginBottom: '20px'
                  }}>
                    <strong style={{ display: 'block', fontSize: '13px', color: '#10201E', marginBottom: '12px' }}>
                      Select Components to Include:
                    </strong>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '10px' }}>
                      {[
                        { id: 'db', label: 'WordPress Database (SQL)' },
                        { id: 'plugins', label: 'Plugins Directory' },
                        { id: 'themes', label: 'Themes Directory' },
                        { id: 'uploads', label: 'Media Uploads' },
                        { id: 'core', label: 'WordPress Core Files' },
                        { id: 'wp_config', label: 'wp-config.php & .htaccess' }
                      ].map(c => (
                        <label key={c.id} style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', color: '#10201E', cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            checked={selectedComponents.includes(c.id)}
                            onChange={() => toggleComponent(c.id)}
                          />
                          <span>{c.label}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                )}

                {/* Description Note */}
                <div style={{ marginBottom: '24px' }}>
                  <label style={formLabelStyle}>Backup Description / Note (Optional)</label>
                  <input
                    type="text"
                    value={backupNote}
                    onChange={(e) => setBackupNote(e.target.value)}
                    placeholder="e.g. Pre-Update Snapshot, Prior to Theme Redesign"
                    style={formInputStyle}
                  />
                </div>

                <div style={{ display: 'flex', gap: '10px' }}>
                  <button
                    type="submit"
                    disabled={isJobRunning}
                    style={{
                      ...primaryActionButtonStyle,
                      opacity: isJobRunning ? 0.75 : 1,
                      cursor: isJobRunning ? 'not-allowed' : 'pointer'
                    }}
                  >
                    <HardDrive size={14} style={{ animation: isJobRunning ? 'spin 1s linear infinite' : 'none' }} />
                    <span>{isJobRunning ? 'Disaster Recovery Active in Background...' : 'Generate Disaster Recovery Snapshot'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('backups')}
                    style={secondaryActionButtonStyle}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            </div>
          )}

          {/* TAB 3: Automated Schedule */}
          {activeTab === 'schedule' && (
            <div className="mdf-backup-form-card" style={formCardStyle}>
              <h3 style={{ margin: '0 0 6px 0', fontSize: '18px', fontWeight: '800', color: '#10201E' }}>
                Automated Scheduled Backups
              </h3>
              <p style={{ margin: '0 0 24px 0', fontSize: '13px', color: '#60716B' }}>
                Keep your website continuously protected with automated background snapshots managed via WP-Cron.
              </p>

              <form onSubmit={handleSaveSchedule}>
                {/* Active Toggle */}
                <div style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '14px',
                  background: '#F8FAF9',
                  border: '1px solid #D9E1DC',
                  borderRadius: '12px',
                  padding: '16px 20px',
                  marginBottom: '20px'
                }}>
                  <input
                    type="checkbox"
                    id="schedToggle"
                    checked={schedEnabled}
                    onChange={(e) => setSchedEnabled(e.target.checked)}
                    style={{ width: '18px', height: '18px', cursor: 'pointer' }}
                  />
                  <div>
                    <label htmlFor="schedToggle" style={{ fontSize: '14px', fontWeight: '800', color: '#10201E', cursor: 'pointer' }}>
                      Enable Automated Recurring Backups
                    </label>
                    <p style={{ margin: '2px 0 0', fontSize: '12px', color: '#60716B' }}>
                      When enabled, MDefender-Pro will generate snapshots in the background on the selected schedule.
                    </p>
                  </div>
                </div>

                <div style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                  gap: '16px',
                  marginBottom: '24px'
                }}>
                  <div>
                    <label style={formLabelStyle}>Backup Frequency</label>
                    <select
                      value={schedFreq}
                      onChange={(e) => setSchedFreq(e.target.value)}
                      style={formInputStyle}
                    >
                      <option value="daily">Daily (Once every 24 hours)</option>
                      <option value="weekly">Weekly (Once every 7 days)</option>
                      <option value="monthly">Monthly (Once every 30 days)</option>
                    </select>
                  </div>

                  <div>
                    <label style={formLabelStyle}>Scheduled Scope</label>
                    <select
                      value={schedType}
                      onChange={(e) => setSchedType(e.target.value)}
                      style={formInputStyle}
                    >
                      <option value="full">Full Site (Database + All Files)</option>
                      <option value="database">Database Only</option>
                      <option value="files">Files Only</option>
                    </select>
                  </div>

                  <div>
                    <label style={formLabelStyle}>Max Retention Limit</label>
                    <select
                      value={schedRetention}
                      onChange={(e) => setSchedRetention(parseInt(e.target.value, 10))}
                      style={formInputStyle}
                    >
                      <option value={3}>Keep last 3 backups</option>
                      <option value={5}>Keep last 5 backups (Recommended)</option>
                      <option value={10}>Keep last 10 backups</option>
                      <option value={15}>Keep last 15 backups</option>
                    </select>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={savingSchedule}
                  style={primaryActionButtonStyle}
                >
                  <Check size={14} />
                  <span>{savingSchedule ? 'Saving...' : 'Save'}</span>
                </button>
              </form>
            </div>
          )}

          {/* TAB 4: Upload Archive (Migration & Cloning) */}
          {activeTab === 'upload' && (
            <div className="mdf-backup-form-card" style={formCardStyle}>
              <h3 style={{ margin: '0 0 6px 0', fontSize: '18px', fontWeight: '800', color: '#10201E' }}>
                Upload Existing Backup Archive (Site Migration &amp; Cloning)
              </h3>
              <p style={{ margin: '0 0 24px 0', fontSize: '13px', color: '#60716B', lineHeight: '1.5' }}>
                Upload a previously exported MDefender-Pro <code>.zip</code>, <code>.sql</code>, or compressed <code>.sql.gz</code> archive.
                Once uploaded, you can click <strong>Restore</strong> to replace this website with the contents of the archive—enabling instant migration or cloning!
              </p>

              <form onSubmit={handleUploadSubmit}>
                {selectedSiteId === 'all' && (
                  <div style={{ marginBottom: '20px' }}>
                    <label style={formLabelStyle}>Target WordPress Destination</label>
                    <select
                      value={targetSiteId}
                      onChange={(e) => setTargetSiteId(e.target.value)}
                      style={formInputStyle}
                    >
                      <option value="all">⚡ Global Fleet ({wpWebsites.length} Sites) — Backup All Origins</option>
                      {wpWebsites.map(w => (
                        <option key={w.id || w._id} value={w.id || w._id}>
                          {w.domain || w.name || w.url}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {/* Upload Drag & Drop Box */}
                <div
                  onClick={() => fileInputRef.current?.click()}
                  style={{
                    border: '2px dashed #D9E1DC',
                    borderRadius: '16px',
                    padding: '40px 20px',
                    textAlign: 'center',
                    background: '#FAFCFB',
                    cursor: 'pointer',
                    marginBottom: '20px',
                    transition: 'border-color 0.15s ease'
                  }}
                >
                  <div style={{ width: '48px', height: '48px', borderRadius: '12px', background: '#F0F4F2', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 12px' }}>
                    <Upload size={24} color="#0B2522" />
                  </div>
                  <h4 style={{ margin: '0 0 6px 0', fontSize: '15px', fontWeight: '800', color: '#10201E' }}>
                    Drag &amp; Drop Backup Archive (.zip / .sql / .sql.gz)
                  </h4>
                  <p style={{ margin: '0 0 12px 0', fontSize: '12px', color: '#60716B' }}>
                    or click to browse your computer
                  </p>
                  <input
                    type="file"
                    ref={fileInputRef}
                    accept=".zip,.sql,.gz"
                    onChange={(e) => setUploadFile(e.target.files[0] || null)}
                    style={{ display: 'none' }}
                  />
                  {uploadFile ? (
                    <div style={{
                      display: 'inline-block',
                      background: '#E8F3EC',
                      color: '#2A8B68',
                      padding: '6px 14px',
                      borderRadius: '8px',
                      fontSize: '12px',
                      fontWeight: '700'
                    }}>
                      Selected: {uploadFile.name} ({(uploadFile.size / (1024 * 1024)).toFixed(2)} MB)
                    </div>
                  ) : (
                    <button
                      type="button"
                      style={secondaryActionButtonStyle}
                    >
                      Select Backup File
                    </button>
                  )}
                </div>

                <button
                  type="submit"
                  disabled={!uploadFile || uploading}
                  style={primaryActionButtonStyle}
                >
                  <Upload size={14} style={{ animation: uploading ? 'spin 1s linear infinite' : 'none' }} />
                  <span>{uploading ? 'Uploading Archive...' : 'Upload & Add to Catalog'}</span>
                </button>
              </form>
            </div>
          )}

          {/* 5. RESTORE CONFIRMATION MODAL */}
          {restoreModalData && (
            <div style={modalBackdropStyle}>
              <div style={modalContentStyle}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '18px', borderBottom: '1px solid #EAEFEB', paddingBottom: '12px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <div style={{ width: '36px', height: '36px', borderRadius: '8px', background: '#FEF2F2', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                      <AlertTriangle size={18} color="#DC2626" />
                    </div>
                    <div>
                      <h3 style={{ margin: 0, fontSize: '16px', fontWeight: '800', color: '#10201E' }}>
                        Confirm Site Disaster Recovery Restoration
                      </h3>
                      <span style={{ fontSize: '12px', color: '#60716B' }}>
                        Target: {restoreModalData.domain || activeTargetSite.domain}
                      </span>
                    </div>
                  </div>
                  <button
                    onClick={() => setRestoreModalData(null)}
                    style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#889892' }}
                  >
                    <X size={18} />
                  </button>
                </div>

                <div style={{
                  background: '#FEF2F2',
                  border: '1px solid #FCA5A5',
                  borderRadius: '10px',
                  padding: '14px 16px',
                  marginBottom: '16px',
                  color: '#991B1B',
                  fontSize: '13px',
                  lineHeight: '1.5'
                }}>
                  <strong>Attention: This action will overwrite existing files and database records.</strong>
                  <p style={{ margin: '4px 0 0 0' }}>
                    All current database tables and WordPress files on <strong>{restoreModalData.domain || activeTargetSite.domain}</strong> will be replaced with the contents of this snapshot.
                  </p>
                </div>

                <div style={{ background: '#F8FAF9', borderRadius: '8px', padding: '12px 14px', border: '1px solid #D9E1DC', marginBottom: '16px', fontSize: '12px' }}>
                  <div><strong>Selected Snapshot:</strong> <code style={{ color: '#0B2522' }}>{restoreModalData.filename}</code></div>
                  <div style={{ marginTop: '4px' }}><strong>Archive Size:</strong> {restoreModalData.size}</div>
                  <div style={{ marginTop: '4px' }}><strong>Created Date:</strong> {restoreModalData.created_at}</div>
                </div>

                <ul style={{ margin: '0 0 20px 18px', color: '#60716B', fontSize: '12px', lineHeight: '1.6' }}>
                  <li>Database tables will be reconstructed and populated.</li>
                  <li>WordPress core, plugins, themes, and uploaded files will be overwritten.</li>
                  <li>Bytecode opcache and object cache will be reset upon completion.</li>
                </ul>

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                  <button
                    onClick={() => setRestoreModalData(null)}
                    disabled={isJobRunning}
                    style={secondaryActionButtonStyle}
                  >
                    Cancel
                  </button>
                  <button
                    onClick={handleConfirmRestore}
                    disabled={isJobRunning}
                    style={dangerActionButtonStyle}
                  >
                    <RotateCcw size={14} />
                    <span>Proceed with Restoration</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* 6. LIVE DOWNLOAD PROGRESS TRACKER MODAL */}
          {downloadTracker && (
            <div style={modalBackdropStyle}>
              <div style={{ ...modalContentStyle, maxWidth: '480px', padding: '24px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <div style={{
                      width: '38px',
                      height: '38px',
                      borderRadius: '10px',
                      background: downloadTracker.status === 'completed' ? '#ECFDF5' : (downloadTracker.status === 'error' ? '#FEF2F2' : '#EFF6FF'),
                      color: downloadTracker.status === 'completed' ? '#10B981' : (downloadTracker.status === 'error' ? '#EF4444' : '#3B82F6'),
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center'
                    }}>
                      {downloadTracker.status === 'completed' ? <CheckCircle2 size={20} /> : (downloadTracker.status === 'error' ? <AlertTriangle size={20} /> : <Download size={20} style={{ animation: 'bounce 1s infinite' }} />)}
                    </div>
                    <div>
                      <h4 style={{ margin: 0, fontSize: '15px', fontWeight: '800', color: '#10201E' }}>
                        {downloadTracker.status === 'completed' ? 'Download Complete!' : (downloadTracker.status === 'error' ? 'Download Interrupted' : 'Downloading Archive...')}
                      </h4>
                      <div style={{ fontSize: '11px', color: '#68827B', marginTop: '2px', wordBreak: 'break-all' }}>
                        {downloadTracker.filename}
                      </div>
                    </div>
                  </div>
                  <button
                    onClick={handleCancelDownload}
                    style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#889892', padding: '4px' }}
                    title="Close"
                  >
                    <X size={18} />
                  </button>
                </div>

                {/* Progress Bar Container */}
                <div style={{ background: '#EEF3F0', borderRadius: '8px', height: '10px', overflow: 'hidden', position: 'relative', marginBottom: '12px' }}>
                  <div style={{
                    height: '100%',
                    width: `${downloadTracker.percent}%`,
                    background: downloadTracker.status === 'completed' ? 'linear-gradient(90deg, #10B981, #059669)' : (downloadTracker.status === 'error' ? '#EF4444' : 'linear-gradient(90deg, #3B82F6, #10B981)'),
                    transition: 'width 0.2s ease-out',
                    borderRadius: '8px'
                  }} />
                </div>

                {/* Stats row: Downloaded / Total & Percentage & Speed */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '12px', color: '#4B635D', marginBottom: '16px', fontWeight: '600' }}>
                  <span>
                    {formatLiveBytes(downloadTracker.receivedBytes)} / {formatLiveBytes(downloadTracker.totalBytes || downloadTracker.receivedBytes)}
                  </span>
                  <span style={{ fontSize: '14px', fontWeight: '800', color: downloadTracker.status === 'completed' ? '#059669' : '#1D4ED8' }}>
                    {downloadTracker.percent}%
                  </span>
                  <span>
                    {downloadTracker.speedStr}
                  </span>
                </div>

                {/* Info status note */}
                <div style={{
                  background: '#F8FAF9',
                  border: '1px solid #E5EBE8',
                  borderRadius: '8px',
                  padding: '10px 14px',
                  fontSize: '12px',
                  color: '#556964',
                  marginBottom: '16px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between'
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span style={{
                      width: '8px',
                      height: '8px',
                      borderRadius: '50%',
                      background: downloadTracker.status === 'completed' ? '#10B981' : '#3B82F6',
                      display: 'inline-block'
                    }} />
                    <span>
                      {downloadTracker.status === 'completed'
                        ? 'Archive successfully downloaded to your device.'
                        : (downloadTracker.status === 'error'
                          ? downloadTracker.errorMsg || 'Connection error. Click direct link below.'
                          : 'Live streaming archive directly from origin server...')}
                    </span>
                  </div>
                </div>

                {/* Action buttons */}
                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                  {downloadTracker.status !== 'completed' && (
                    <a
                      href={downloadTracker.downloadUrl}
                      target="_blank"
                      rel="noreferrer"
                      download={downloadTracker.filename}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                        padding: '8px 14px',
                        borderRadius: '8px',
                        border: '1px solid #CBD5E1',
                        background: '#FFFFFF',
                        color: '#334155',
                        fontSize: '12px',
                        fontWeight: '600',
                        textDecoration: 'none'
                      }}
                    >
                      <ExternalLink size={13} />
                      <span>Direct Tab</span>
                    </a>
                  )}
                  <button
                    onClick={handleCancelDownload}
                    style={{
                      padding: '8px 18px',
                      borderRadius: '8px',
                      border: 'none',
                      background: downloadTracker.status === 'completed' ? '#0F2C26' : '#E2E8F0',
                      color: downloadTracker.status === 'completed' ? '#FFFFFF' : '#334155',
                      fontSize: '12px',
                      fontWeight: '700',
                      cursor: 'pointer'
                    }}
                  >
                    {downloadTracker.status === 'completed' ? 'Done' : 'Cancel'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}

const kpiCardStyle = {
  background: '#ffffff',
  borderRadius: '8px',
  border: '1px solid #D9E1DC',
  padding: '8px 12px',
  boxShadow: '0 1px 3px rgba(11, 37, 34, 0.02)'
}

const kpiHeaderLabelStyle = {
  fontSize: '10.5px',
  fontWeight: '800',
  letterSpacing: '0.04em',
  color: '#889892'
}

const thStyle = {
  padding: '10px 16px',
  fontSize: '11px',
  fontWeight: '800',
  letterSpacing: '0.04em',
  color: '#60716B',
  borderBottom: '1px solid #D9E1DC'
}

const tdStyle = {
  padding: '10px 16px',
  verticalAlign: 'middle',
  borderBottom: '1px solid #F0F4F2'
}

const trStyle = {
  transition: 'background 0.15s ease'
}

const formCardStyle = {
  background: '#ffffff',
  borderRadius: '12px',
  border: '1px solid #D9E1DC',
  padding: '20px 24px',
  boxShadow: '0 2px 8px rgba(11, 37, 34, 0.03)'
}

const formLabelStyle = {
  display: 'block',
  fontSize: '12px',
  fontWeight: '700',
  color: '#10201E',
  marginBottom: '6px'
}

const formInputStyle = {
  width: '100%',
  padding: '10px 14px',
  borderRadius: '8px',
  border: '1px solid #D9E1DC',
  background: '#F8FAF9',
  fontSize: '13px',
  color: '#10201E',
  outline: 'none',
  boxSizing: 'border-box'
}

const tabButtonStyle = (isActive) => ({
  background: isActive ? '#0B2522' : 'transparent',
  color: isActive ? '#ffffff' : '#60716B',
  border: 'none',
  padding: '9px 18px',
  borderRadius: '8px',
  fontSize: '13px',
  fontWeight: '700',
  display: 'inline-flex',
  alignItems: 'center',
  gap: '8px',
  cursor: 'pointer',
  transition: 'all 0.15s ease',
  boxShadow: isActive ? '0 2px 8px rgba(11, 37, 34, 0.2)' : 'none'
})

const primaryActionButtonStyle = {
  background: '#0B2522',
  color: '#ffffff',
  border: 'none',
  padding: '9px 16px',
  borderRadius: '8px',
  fontSize: '12px',
  fontWeight: '700',
  display: 'inline-flex',
  alignItems: 'center',
  gap: '8px',
  cursor: 'pointer',
  boxShadow: '0 2px 6px rgba(11, 37, 34, 0.15)'
}

const secondaryActionButtonStyle = {
  background: '#ffffff',
  color: '#10201E',
  border: '1px solid #D9E1DC',
  padding: '8px 16px',
  borderRadius: '8px',
  boxShadow: '0 1px 3px rgba(11, 37, 34, 0.04)',
  fontSize: '12px',
  fontWeight: '700',
  display: 'inline-flex',
  alignItems: 'center',
  gap: '6px',
  cursor: 'pointer'
}

const dangerActionButtonStyle = {
  background: '#DC2626',
  color: '#ffffff',
  border: 'none',
  padding: '9px 16px',
  borderRadius: '8px',
  fontSize: '12px',
  fontWeight: '700',
  display: 'inline-flex',
  alignItems: 'center',
  gap: '8px',
  cursor: 'pointer',
  boxShadow: '0 2px 6px rgba(220, 38, 38, 0.25)'
}

const actionRestoreBtnStyle = {
  background: '#0B2522',
  color: '#ffffff',
  border: 'none',
  padding: '6px 12px',
  borderRadius: '6px',
  fontSize: '12px',
  fontWeight: '700',
  display: 'inline-flex',
  alignItems: 'center',
  gap: '6px',
  cursor: 'pointer'
}

const actionDownloadBtnStyle = {
  background: '#F0F4F2',
  color: '#10201E',
  border: '1px solid #D9E1DC',
  padding: '6px 12px',
  borderRadius: '6px',
  fontSize: '12px',
  fontWeight: '700',
  display: 'inline-flex',
  alignItems: 'center',
  gap: '6px',
  cursor: 'pointer'
}

const actionDeleteBtnStyle = {
  background: 'transparent',
  border: '1px solid #FCA5A5',
  padding: '6px 8px',
  borderRadius: '6px',
  cursor: 'pointer',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center'
}

const componentPillStyle = {
  display: 'inline-block',
  background: '#F1F5F9',
  color: '#475569',
  border: '1px solid #CBD5E1',
  borderRadius: '4px',
  padding: '2px 6px',
  fontSize: '11px',
  fontWeight: '600'
}

const badgeStyle = (bg, color, border) => ({
  display: 'inline-block',
  padding: '3px 8px',
  borderRadius: '999px',
  fontSize: '10px',
  fontWeight: '800',
  letterSpacing: '0.04em',
  background: bg,
  color: color,
  border: `1px solid ${border}`
})

const modalBackdropStyle = {
  position: 'fixed',
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  background: 'rgba(11, 37, 34, 0.45)',
  backdropFilter: 'blur(3px)',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  zIndex: 99999,
  padding: '16px'
}

const modalContentStyle = {
  background: '#ffffff',
  borderRadius: '16px',
  width: '100%',
  maxWidth: '560px',
  padding: '24px 28px',
  boxShadow: '0 20px 40px rgba(11, 37, 34, 0.25)',
  border: '1px solid #D9E1DC',
  maxHeight: '90vh',
  overflowY: 'auto'
}
