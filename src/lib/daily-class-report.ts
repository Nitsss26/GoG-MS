/**
 * SERVER-ONLY: Daily Class Report for OMs — Monday to Friday at 18:00 (institution time zone).
 *
 * Every OM gets one email with one coloured PDF attached: a section (page) per college of the OM (the same colleges
 * and professors the OM sees in Class Verification), listing every class of that day — submitted or not
 * ("Report Pending") — with attendance, the professor's notes and assignment (links) and class snapshots. CC: the usual Tech Team / admin copy (HR is not
 * copied, like the other academic mails). No email when the OM has no class that day.
 *
 * Runs from the in-process scheduler (src/lib/scheduler.ts) and from /api/cron/daily-class-report.
 * Never twice: one JobRun per day ("daily-class-report:<date>") and one ReminderLog per OM per day.
 */
import { Employee, JobRun, ReminderLog } from '@/models/Schemas';
import { zonedNow, ACADEMIC_TZ, getAcademicScope, professorsInScope, nowISO, type AcademicScope } from '@/lib/academic';
import { buildClassList } from '@/lib/class-record-workflow';
import { CLASS_STATUS_LABEL, roleShort } from '@/lib/academic-status';
import { sendMailInternal } from '@/lib/mail-server';
import { getAcademicNotificationTemplate } from '@/lib/mail-templates';

export const DAILY_REPORT_MINUTES = 18 * 60;          // 6:00 PM
const WORK_DAYS = [1, 2, 3, 4, 5];                     // Monday – Friday
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The report day (YYYY-MM-DD) when it is Monday–Friday and 18:00 has passed, else null */
export function dailyReportDue(at: Date = new Date()): string | null {
    const z = zonedNow(at);
    return WORK_DAYS.includes(z.dow) && z.minutes >= DAILY_REPORT_MINUTES ? z.ymd : null;
}

async function claim(model: any, key: string, extra: any) {
    await model.init();
    try { await model.create({ key, ...extra }); return true; }
    catch (e: any) {
        if (e?.code !== 11000) throw e;
        const retried = await model.findOneAndUpdate({ key, status: 'FAILED' }, { $set: { ...extra } });
        return !!retried;
    }
}

const dmy = (ymd: string) => (/^\d{4}-\d{2}-\d{2}$/.test(ymd) ? `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}/${ymd.slice(0, 4)}` : ymd || '');
const dayName = (ymd: string) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' });
const dmyTime = (iso?: string) => {
    if (!iso) return '';
    const d = new Date(iso); if (isNaN(d.getTime())) return '';
    return d.toLocaleString('en-GB', { timeZone: ACADEMIC_TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }).replace(',', '');
};

// ───────────── one class → one sheet row (same rules as the Class Verification table) ─────────────
const REVERTED = ['OM_REVERTED', 'CL_CH_REVERTED'];
const OM_DONE = ['OM_VERIFIED', 'PENDING_CL_CH', 'CL_CH_VERIFIED', 'PENDING_HOI', 'COMPLETED', 'CL_CH_REVERTED'];
export function classRow(item: any, now: number = Date.now()) {
    const rep: any = item.virtual ? null : item;
    const ps: string = item.pipelineStatus || 'PENDING_PROFESSOR';
    const recorded = !item.virtual && ps !== 'PENDING_PROFESSOR';
    const started = (() => { const t = new Date(`${item.date}T${String(item.timeStart || '').padStart(5, '0')}:00+05:30`).getTime(); return !isNaN(t) && t <= now; })();
    const report = REVERTED.includes(ps) ? 'Reverted' : recorded ? (ps === 'COMPLETED' ? 'Verified' : 'Submitted')
        : item.classEnded ? 'Report Pending' : started ? 'In Progress' : 'Scheduled';
    const om = rep?.omVerification || {};
    const fin = rep?.finalVerification?.status === 'VERIFIED' ? rep.finalVerification
        : rep?.hoiVerification?.status === 'VERIFIED' ? { ...rep.hoiVerification, role: rep.hoiVerification.role || 'HOI' } : (rep?.finalVerification || {});
    const omState = !recorded && ps !== 'OM_REVERTED' ? '—' : ps === 'OM_REVERTED' ? 'Sent back' : OM_DONE.includes(ps) ? 'Verified' : 'Pending';
    const finalState = !recorded && ps !== 'OM_REVERTED' ? '—' : ps === 'COMPLETED' ? 'Verified' : ps === 'CL_CH_REVERTED' ? 'Sent back'
        : ['OM_VERIFIED', 'PENDING_CL_CH', 'CL_CH_VERIFIED', 'PENDING_HOI'].includes(ps) ? 'Pending' : 'Waiting for OM';
    const omDone = omState === 'Verified' || omState === 'Sent back';
    const finDone = finalState === 'Verified' || finalState === 'Sent back';
    const notesUrl = rep?.lectureNotes?.notesUrl || '';
    return {
        'Time': [item.timeStart, item.timeStop].filter(Boolean).join(' - '),
        'Lecture #': item.lectureNumber ?? '',
        'Professor': item.facultyName || '',
        'Subject': item.courseName || item.subjectName || '',
        'Subject Code': item.subjectCode || '',
        'Topic': item.topicsCovered || '',
        'Class / Course': item.className || item.stream || '',
        'Year': item.year || '', 'Semester': item.semester || '', 'Section': item.section || '',
        'Lecture Type': item.lectureType || '',
        'Attendees': recorded && typeof rep?.numberOfAttendees === 'number' && rep?.totalStudents ? rep.numberOfAttendees : '',
        'Total Students': recorded && rep?.totalStudents ? rep.totalStudents : '',
        'Report': report,
        'Status': CLASS_STATUS_LABEL[ps] || ps,
        'OM Verification': omState,
        'OM Verified By': omDone ? om.byName || '' : '',
        'OM Time': omDone ? dmyTime(om.at) : '',
        'Final Verification (CL / CH / HOI)': finalState,
        'Final By': finDone ? [roleShort(fin.role) || fin.role || '', fin.byName ? `(${fin.byName})` : ''].filter(Boolean).join(' ') : '',
        'Final Time': finDone ? dmyTime(fin.at) : '',
        'Sent Back Reason': ps === 'OM_REVERTED' ? om.comment || '' : ps === 'CL_CH_REVERTED' ? fin.comment || rep?.clRemarks || '' : '',
        'Notes': notesUrl || (rep?.notesMissing ? `Not submitted${rep?.notesMissingReason ? `: ${rep.notesMissingReason}` : ''}` : (!recorded && item.classEnded) ? 'Pending' : ''),
        'Assignment': rep?.assignment?.assignmentUrl || (rep?.assignment?.hasAssignment ? 'Uploaded' : ''),
    };
}

// ───────────── the PDF (A4 landscape, one section per college) ─────────────
export type CollegeSheet = { college: string; items: any[]; rows: Record<string, any>[] };
export const sheetCounts = (rows: Record<string, any>[], items: any[] = []) => ({
    total: rows.length,
    submitted: rows.filter(r => ['Submitted', 'Verified', 'Reverted'].includes(r.Report)).length,
    pending: rows.filter(r => r.Report === 'Report Pending').length,
    verified: rows.filter(r => r.Report === 'Verified').length,
    notes: items.filter(it => !it.virtual && it.pipelineStatus !== 'PENDING_PROFESSOR' && it.lectureNotes?.notesUrl).length,
});

const isUrl = (v: any) => typeof v === 'string' && /^https?:\/\//i.test(v.trim());
const snapshotsOf = (it: any): string[] => Array.from(new Set([...(Array.isArray(it.snapshotUrls) ? it.snapshotUrls : []), it.classPhotoUrl].filter(isUrl))) as string[];
const fileLabel = (url: string) => {
    if (/drive\.google|docs\.google/i.test(url)) return 'Drive link';
    try { const last = decodeURIComponent(new URL(url).pathname.split('/').pop() || ''); return last && /\.[a-z0-9]{2,5}$/i.test(last) ? last.slice(-28) : 'Link'; } catch { return 'Link'; }
};
/** small JPEG of a class snapshot (Cloudinary thumbnail when possible); null when it cannot be fetched */
async function fetchThumb(url: string, cache: Map<string, Uint8Array | null>): Promise<{ data: Uint8Array; fmt: 'JPEG' | 'PNG' } | null> {
    let u = url.trim();
    if (/res\.cloudinary\.com\//.test(u) && /\/image\/upload\//.test(u)) u = u.replace('/image/upload/', '/image/upload/w_240,h_160,c_fill,q_70,f_jpg/');
    if (!cache.has(u)) {
        let bytes: Uint8Array | null = null;
        try {
            const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 8000);
            const r = await fetch(u, { signal: ctl.signal }); clearTimeout(timer);
            if (r.ok) { const b = new Uint8Array(await r.arrayBuffer()); if (b.length && b.length < 1_500_000) bytes = b; }
        } catch { bytes = null; }
        cache.set(u, bytes);
    }
    const b = cache.get(u);
    if (!b) return null;
    if (b[0] === 0xff && b[1] === 0xd8) return { data: b, fmt: 'JPEG' };
    if (b[0] === 0x89 && b[1] === 0x50) return { data: b, fmt: 'PNG' };
    return null;   // webp / heic … not embeddable: the cell keeps a link instead
}

const RGB: Record<string, [number, number, number]> = {
    band: [6, 95, 70], teal: [15, 118, 110], blue: [3, 105, 161], green: [4, 120, 87], purple: [126, 34, 206], amber: [180, 83, 9],
    rose: [190, 18, 60], ink: [24, 24, 27], muted: [113, 113, 122], line: [228, 228, 231], zebra: [250, 250, 250], link: [37, 99, 235], linkP: [126, 34, 206],
};
const PILL: Record<string, [[number, number, number], [number, number, number]]> = {
    pending: [[255, 237, 213], [154, 52, 18]], warn: [[254, 243, 199], [146, 64, 14]], grey: [[244, 244, 245], [113, 113, 122]],
};
const MAX_PHOTOS_PER_CLASS = 3;

/** One PDF: for every college a page with the title band, 4 summary cards and the class table */
export async function buildDailyPdf(sheets: CollegeSheet[], date: string, omName: string): Promise<Buffer> {
    const { jsPDF } = await import('jspdf');
    const autoTableMod: any = await import('jspdf-autotable');
    const autoTable = autoTableMod.default || autoTableMod.autoTable;
    const doc: any = new jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
    const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight(), M = 28;
    const cache = new Map<string, Uint8Array | null>();
    const generated = dmyTime(new Date().toISOString());

    const pill = (x: number, y: number, text: string, kind: keyof typeof PILL) => {
        const [bg, fg] = PILL[kind];
        doc.setFont('helvetica', 'bold'); doc.setFontSize(7.5);
        const w = doc.getTextWidth(text) + 12;
        doc.setFillColor(...bg); doc.roundedRect(x, y, w, 13, 6.5, 6.5, 'F');
        doc.setTextColor(...fg); doc.text(text, x + 6, y + 9.2);
    };
    const link = (x: number, y: number, text: string, url: string, colour: [number, number, number]) => {
        doc.setFont('helvetica', 'bold'); doc.setFontSize(8.5); doc.setTextColor(...colour);
        doc.textWithLink(text, x, y, { url });
        const w = doc.getTextWidth(text); doc.setDrawColor(...colour); doc.setLineWidth(0.5); doc.line(x, y + 1.5, x + w, y + 1.5);
    };
    const small = (x: number, y: number, text: string) => { doc.setFont('helvetica', 'normal'); doc.setFontSize(7); doc.setTextColor(...RGB.muted); doc.text(text, x, y); };

    for (let si = 0; si < sheets.length; si++) {
        const s = sheets[si];
        if (si > 0) doc.addPage();
        // title band
        doc.setFillColor(...RGB.band); doc.roundedRect(M, M, W - 2 * M, 52, 8, 8, 'F');
        doc.setTextColor(255, 255, 255); doc.setFont('helvetica', 'bold'); doc.setFontSize(15);
        doc.text(String(s.college).slice(0, 80), M + 16, M + 22);
        doc.setFont('helvetica', 'normal'); doc.setFontSize(9);
        doc.text(`Daily Class Report  ·  ${dmy(date)} (${dayName(date)})  ·  OM: ${omName}`, M + 16, M + 39);
        doc.setFillColor(255, 255, 255); doc.roundedRect(W - M - 86, M + 15, 72, 22, 5, 5, 'F');
        doc.setTextColor(...RGB.band); doc.setFont('helvetica', 'bold'); doc.setFontSize(11); doc.text('GoG OMS', W - M - 76, M + 30);
        // summary cards
        const c = sheetCounts(s.rows, s.items);
        const cards: [string, number, [number, number, number], [number, number, number], [number, number, number]][] = [
            ['TOTAL CLASSES', c.total, [244, 244, 245], [228, 228, 231], RGB.ink],
            ['SUBMITTED', c.submitted, [219, 234, 254], [191, 219, 254], [30, 64, 175]],
            ['REPORT PENDING', c.pending, [255, 237, 213], [254, 215, 170], [154, 52, 18]],
            ['NOTES UPLOADED', c.notes, [220, 252, 231], [187, 247, 208], [22, 101, 52]],
        ];
        const cw = (W - 2 * M - 3 * 10) / 4, cy = M + 64;
        cards.forEach(([label, n, bg, border, fg], k) => {
            const x = M + k * (cw + 10);
            doc.setFillColor(...bg); doc.setDrawColor(...border); doc.setLineWidth(0.8); doc.roundedRect(x, cy, cw, 44, 6, 6, 'FD');
            doc.setTextColor(...fg); doc.setFont('helvetica', 'bold'); doc.setFontSize(7.5); doc.text(label, x + 10, cy + 14);
            doc.setFontSize(17); doc.text(String(n), x + 10, cy + 36);
        });
        if (!s.items.length) {
            doc.setFont('helvetica', 'italic'); doc.setFontSize(11); doc.setTextColor(...RGB.muted);
            doc.text('No classes scheduled at this college today.', W / 2, cy + 90, { align: 'center' });
            continue;
        }
        // photos of every class of this college (fetched before drawing)
        const photos = await Promise.all(s.items.map(async it => {
            const urls = snapshotsOf(it).slice(0, MAX_PHOTOS_PER_CLASS);
            return { urls, total: snapshotsOf(it).length, imgs: await Promise.all(urls.map(u => fetchThumb(u, cache))) };
        }));
        const head = [['TIME', 'PROFESSOR', 'SUBJECT', 'TOPIC', 'CLASS', 'ATTENDANCE', 'NOTES', 'ASSIGNMENT', 'CLASS SNAPSHOT', 'REMARKS']];
        const headColour = [RGB.teal, RGB.teal, RGB.teal, RGB.teal, RGB.teal, RGB.blue, RGB.green, RGB.purple, RGB.amber, RGB.rose];
        const body = s.items.map(it => {
            const reported = !it.virtual && it.pipelineStatus !== 'PENDING_PROFESSOR';
            return [
                [it.timeStart, it.timeStop].filter(Boolean).join(' – '), it.facultyName || '', it.courseName || '', it.topicsCovered || '',
                it.className || [it.stream, it.year, it.section].filter(Boolean).join(' ') || '—', '', '', '', '',
                reported ? String(it.issuesFaced || '').trim() || '—' : '—',
            ];
        });
        autoTable(doc, {
            head, body, startY: cy + 56, margin: { left: M, right: M, top: M + 18, bottom: 34 }, theme: 'plain', showHead: 'everyPage',
            styles: { font: 'helvetica', fontSize: 8.5, textColor: RGB.ink, cellPadding: { top: 6, right: 5, bottom: 6, left: 5 }, valign: 'top', overflow: 'linebreak', minCellHeight: 22 },
            headStyles: { fontStyle: 'bold', fontSize: 7.5, textColor: [255, 255, 255], cellPadding: { top: 7, right: 5, bottom: 7, left: 5 } },
            columnStyles: {
                0: { cellWidth: 66, fontSize: 8 }, 1: { cellWidth: 80, fontStyle: 'bold' }, 2: { cellWidth: 64 }, 3: { cellWidth: 80 }, 4: { cellWidth: 54 },
                5: { cellWidth: 72 }, 6: { cellWidth: 84 }, 7: { cellWidth: 88 }, 8: { cellWidth: 98 }, 9: { cellWidth: 100, fontSize: 7.5 },
            },
            didParseCell: (d: any) => {
                if (d.section === 'head') { d.cell.styles.fillColor = headColour[d.column.index]; return; }
                if (d.row.index % 2 === 1) d.cell.styles.fillColor = RGB.zebra;
                if (d.column.index === 8 && photos[d.row.index]?.imgs.some(Boolean)) d.cell.styles.minCellHeight = 52;
                if (d.column.index === 9 && d.cell.raw === '—') d.cell.styles.textColor = RGB.muted;
                if (d.column.index >= 6 && d.column.index <= 8) d.cell.styles.minCellHeight = Math.max(d.cell.styles.minCellHeight || 0, 30);
            },
            didDrawCell: (d: any) => {
                if (d.section !== 'body') return;
                const it = s.items[d.row.index]; const row = s.rows[d.row.index];
                const rep = it.virtual || it.pipelineStatus === 'PENDING_PROFESSOR' ? null : it;
                const x = d.cell.x + 5, y = d.cell.y + 6;
                // bottom rule under every cell of the row
                doc.setDrawColor(...RGB.line); doc.setLineWidth(0.6); doc.line(d.cell.x, d.cell.y + d.cell.height, d.cell.x + d.cell.width, d.cell.y + d.cell.height);
                if (d.column.index === 5) {
                    if (!rep) pill(x, y - 1, row.Report === 'Report Pending' ? 'Report Pending' : row.Report, row.Report === 'Report Pending' ? 'pending' : 'grey');
                    else { doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(...RGB.ink); doc.text(rep.totalStudents ? `${rep.numberOfAttendees ?? 0} / ${rep.totalStudents}` : '—', x, y + 8); }
                }
                if (d.column.index === 6) {
                    if (!rep) { small(x, y + 8, '—'); return; }
                    const url = rep.lectureNotes?.notesUrl;
                    if (isUrl(url)) { link(x, y + 8, 'View Notes', url, RGB.link); small(x, y + 19, fileLabel(url)); }
                    else if (rep.notesMissing) { pill(x, y - 1, 'Not submitted', 'warn'); if (rep.notesMissingReason) { doc.setFont('helvetica', 'normal'); doc.setFontSize(7); doc.setTextColor(...RGB.muted); doc.text(doc.splitTextToSize(`Reason: ${rep.notesMissingReason}`, d.cell.width - 10).slice(0, 2), x, y + 21); } }
                    else small(x, y + 8, '—');
                }
                if (d.column.index === 7) {
                    if (!rep) { small(x, y + 8, '—'); return; }
                    const a = rep.assignment || {};
                    if (isUrl(a.assignmentUrl)) { link(x, y + 8, 'View Assignment', a.assignmentUrl, RGB.linkP); if (a.deadline) small(x, y + 19, `Due ${dmy(String(a.deadline).slice(0, 10))}`); }
                    else if (a.hasAssignment) { doc.setFont('helvetica', 'bold'); doc.setFontSize(8.5); doc.setTextColor(...RGB.linkP); doc.text(a.title ? String(a.title).slice(0, 26) : 'Assignment given', x, y + 8); if (a.deadline) small(x, y + 19, `Due ${dmy(String(a.deadline).slice(0, 10))}`); }
                    else pill(x, y - 1, 'No assignment', 'grey');
                }
                if (d.column.index === 8) {
                    const ph = photos[d.row.index];
                    if (!rep || !ph?.urls.length) { small(x, y + 8, '—'); return; }
                    let px = x; let drawn = 0;
                    ph.imgs.forEach((img, k) => {
                        if (!img || drawn >= 2) return;
                        try { doc.addImage(img.data, img.fmt, px, y - 1, 46, 31, undefined, 'FAST'); doc.link(px, y - 1, 46, 31, { url: ph.urls[k] }); px += 50; drawn++; } catch { /* unreadable image */ }
                    });
                    if (!drawn) { link(x, y + 8, ph.total > 1 ? `Open photos (${ph.total})` : 'Open photo', ph.urls[0], RGB.link); return; }
                    small(x, y + 40, `${ph.total} photo${ph.total === 1 ? '' : 's'}`);
                }
            },
            // continuation pages of a long college table get a small heading
            willDrawPage: (d: any) => {
                if (d.pageNumber > 1) { doc.setFont('helvetica', 'bold'); doc.setFontSize(9); doc.setTextColor(...RGB.band); doc.text(`${s.college} — Daily Class Report — ${dmy(date)} (continued)`, M, M + 8); }
            },
        });
    }
    // footer on every page
    const pages = doc.getNumberOfPages();
    for (let p = 1; p <= pages; p++) {
        doc.setPage(p);
        doc.setDrawColor(...RGB.line); doc.setLineWidth(0.6); doc.line(M, H - 26, W - M, H - 26);
        doc.setFont('helvetica', 'normal'); doc.setFontSize(7.5); doc.setTextColor(...RGB.muted);
        doc.text(`Generated by GoG OMS · ${generated} · Links open the notes / assignment · photos: class snapshots uploaded by the professor`, M, H - 14);
        doc.text(`Page ${p} of ${pages}`, W - M, H - 14, { align: 'right' });
    }
    return Buffer.from(doc.output('arraybuffer'));
}

// ───────────── the OM's colleges and classes of one day ─────────────
const sameCollege = (c: { id: string; name: string; keys?: string[] }, v?: string) => {
    const x = String(v || '').trim().toLowerCase();
    return !!x && [c.id, c.name, ...(c.keys || [])].some(k => String(k || '').trim().toLowerCase() === x);
};

/** One sheet per college of the OM (as in Class Verification), with that day's classes of the college */
export async function omDailySheets(om: any, date: string): Promise<CollegeSheet[]> {
    const scope: AcademicScope = await getAcademicScope({ role: 'OM', employee: om });
    const sheets: CollegeSheet[] = [];
    const seen = new Set<string>();
    for (const c of scope.colleges) {
        const profs = await professorsInScope(scope, c.id);
        const items = profs.length ? await buildClassList(profs, date, date, { includePlanned: true }) : [];
        const mine = items.filter((it: any) => {
            const ok = it.college ? sameCollege(c, it.college) : sameCollege(c, profs.find((p: any) => p.id === it.facultyId)?.location);
            if (!ok || seen.has(String(it._id))) return false;
            seen.add(String(it._id)); return true;
        });
        mine.sort((a: any, b: any) => String(a.facultyName || '').localeCompare(String(b.facultyName || '')) || String(a.timeStart || '').localeCompare(String(b.timeStart || '')));
        sheets.push({ college: c.name || c.id, items: mine, rows: mine.map((it: any) => classRow(it)) });
    }
    return sheets;
}

export type DailyRunOptions = { at?: Date; date?: string; trigger?: string; force?: boolean; dryRun?: boolean };

export async function runDailyClassReports(opts: DailyRunOptions = {}) {
    const at = opts.at || new Date();
    let date = dailyReportDue(at);
    if (!date) {
        if (!opts.force) return { ran: false, reason: `Not a report time (Monday–Friday after 18:00 ${ACADEMIC_TZ}).` };
        date = opts.date && /^\d{4}-\d{2}-\d{2}$/.test(opts.date) ? opts.date : zonedNow(at).ymd;
    }
    const oms: any[] = await Employee.find({ role: 'OM', status: { $ne: 'Inactive' }, isRemoved: { $ne: true } }).lean();

    if (opts.dryRun) {
        const list = [];
        for (const om of oms) {
            const sheets = await omDailySheets(om, date);
            list.push({ id: om.id, name: om.name, email: om.email, colleges: sheets.map(s => ({ college: s.college, ...sheetCounts(s.rows, s.items) })) });
        }
        return { ran: false, dryRun: true, date, oms: list };
    }

    const jobKey = `daily-class-report:${date}`;
    const claimed = await claim(JobRun, jobKey, { job: 'daily-class-report', trigger: opts.trigger || 'manual', startedAt: nowISO(), status: 'RUNNING' });
    if (!claimed) {
        const prev: any = await JobRun.findOne({ key: jobKey }).lean();
        return { ran: false, reason: 'Already ran for this day.', date, previous: prev ? { status: prev.status, startedAt: prev.startedAt, trigger: prev.trigger } : null };
    }
    const summary: Record<string, number> = {};
    const count = (s: string) => { summary[s] = (summary[s] || 0) + 1; };
    try {
        for (const om of oms) {
            try {
                const sheets = await omDailySheets(om, date);
                const total = sheets.reduce((n, s) => n + s.rows.length, 0);
                if (!total) { count('NO_CLASSES'); continue; }
                const email = String(om.email || '').trim();
                if (!EMAIL_RE.test(email) || email.toLowerCase().endsWith('@gog.com')) { count('NO_EMAIL'); continue; }
                const key = `DAILY_CLASS_REPORT:${om.id}:${date}`;
                const mine = await claim(ReminderLog, key, { type: 'DAILY_CLASS_REPORT', recipientId: om.id, recipientEmail: email, weekStartDate: date, status: 'SENDING', createdAt: nowISO(), details: { colleges: sheets.map(s => ({ college: s.college, ...sheetCounts(s.rows, s.items) })) } });
                if (!mine) { count('DUPLICATE'); continue; }
                const buf = await buildDailyPdf(sheets, date, om.name || om.id);
                const all = sheets.flatMap(s => s.rows);
                const c = sheetCounts(all);
                const tpl = getAcademicNotificationTemplate({
                    title: `Daily Class Report — ${dmy(date)} (${dayName(date)})`,
                    greeting: `Dear ${om.name || 'OM'},`,
                    intro: `Please find attached today's class report for your college${sheets.length > 1 ? 's' : ''} (PDF${sheets.length > 1 ? ', one section per college' : ''}).`,
                    rows: [
                        ...sheets.map(s => { const k = sheetCounts(s.rows); return { label: s.college, value: `${k.total} class${k.total === 1 ? '' : 'es'} · ${k.submitted} submitted · ${k.pending} report pending` }; }),
                        { label: 'Total', value: `${c.total} class${c.total === 1 ? '' : 'es'} · ${c.submitted} submitted · ${c.pending} report pending · ${c.verified} verified` },
                    ],
                    note: c.pending ? `${c.pending} class report${c.pending === 1 ? ' is' : 's are'} still pending — please follow up with the professors.` : 'All class reports of today have been submitted.',
                    link: '/academic/verification', linkLabel: 'Open Class Verification', color: '#065f46',
                });
                const fileName = `Daily Class Report - ${dmy(date).replace(/\//g, '-')} - ${(om.name || om.id).replace(/[\\/:*?"<>|]+/g, '-')}.pdf`;
                const res: any = await sendMailInternal({
                    to: email, subject: tpl.subject, html: tpl.html, noHrCc: true,
                    attachments: [{ filename: fileName, content: buf, contentType: 'application/pdf' }],
                });
                const status = res?.success ? 'SENT' : 'FAILED';
                await ReminderLog.updateOne({ key }, { $set: { status, sentAt: nowISO(), error: status === 'FAILED' ? String(res?.error || 'Email could not be sent').slice(0, 300) : '' } });
                count(status);
            } catch (e: any) {
                console.error('[daily-class-report]', om?.id, e?.message);
                count('FAILED');
            }
        }
        await JobRun.updateOne({ key: jobKey }, { $set: { status: 'DONE', finishedAt: nowISO(), result: summary } });
        console.log(`[daily-class-report] ${date}: ${JSON.stringify(summary)}`);
        return { ran: true, date, ...summary };
    } catch (e: any) {
        await JobRun.updateOne({ key: jobKey }, { $set: { status: 'FAILED', finishedAt: nowISO(), error: String(e?.message || e).slice(0, 500) } });
        throw e;
    }
}