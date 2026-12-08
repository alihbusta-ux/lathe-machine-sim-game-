const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

const TEACHER_PIN = process.env.TEACHER_PIN || '1234';

let roomPin = null;             // current 6-digit room PIN (set by teacher host)
let roomActive = false;
const students = new Map();     // studentId -> { name, status, targetDia, targetLen, radii, socketId }

function generateRoomPin() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function broadcastStudents() {
  const list = Array.from(students.entries()).map(([id, s]) => ({
    studentId: id, name: s.name, status: s.status, targetDia: s.targetDia, targetLen: s.targetLen,
  }));
  io.emit('students-list', list);
}

function updateStatus(studentId, status) {
  if (students.has(studentId)) students.get(studentId).status = status;
  io.emit('student-status-update', { studentId, status });
  broadcastStudents();
}

// --- REST API (kept for compatibility, minimal) ---
app.get('/health', (req, res) => {
  res.status(200).json({ ok: true });
});

app.get('/api/students', (req, res) => {
  const list = Array.from(students.entries()).map(([id, s]) => ({ id, name: s.name, status: s.status }));
  res.json(list);
});

app.post('/api/teacher/verify-pin', (req, res) => {
  const pin = String((req.body && req.body.pin) || '');
  if (pin === TEACHER_PIN) res.json({ success: true });
  else res.json({ success: false, message: 'Incorrect teacher PIN.' });
});

app.post('/api/create-room', (req, res) => {
  const pin = String((req.body && req.body.pin) || '');
  if (pin !== TEACHER_PIN) return res.json({ success: false, message: 'Incorrect teacher PIN.' });
  roomPin = generateRoomPin();
  roomActive = true;
  io.emit('room-created', { pin: roomPin });
  res.json({ success: true, pin: roomPin });
});

app.post('/api/join-room', (req, res) => {
  const pin = String((req.body && req.body.pin) || '').trim();
  if (!roomActive || pin !== roomPin) return res.json({ success: false, message: 'Invalid room PIN.' });
  res.json({ success: true });
});

app.post('/api/join-pin', (req, res) => {
  const pin = String((req.body && req.body.pin) || '').trim();
  if (!roomActive || pin !== roomPin) return res.json({ success: false, message: 'Invalid PIN' });
  res.json({ success: true, message: 'Joined successfully!' });
});

// --- SOCKET.IO ---
io.on('connection', (socket) => {
  // Teacher: host the room (must send PIN 1234 to create)
  socket.on('teacher-host', (data) => {
    const pin = String((data && data.pin) || '');
    if (pin !== TEACHER_PIN) {
      socket.emit('host-denied', { message: 'Incorrect teacher PIN.' });
      return;
    }
    socket.join('teachers');
    if (!roomActive || !roomPin) {
      roomPin = generateRoomPin();
      roomActive = true;
    }
    socket.emit('room-created', { pin: roomPin });
    io.emit('room-created', { pin: roomPin });
    broadcastStudents();
  });

  socket.on('teacher-join', () => socket.join('teachers'));

  // Student: join the room
  socket.on('student-join', (data) => {
    const studentId = (data && data.studentId) ? String(data.studentId) : String(data || '');
    const name = (data && data.name) ? String(data.name) : ('Student #' + (studentId || '?'));
    if (!studentId || studentId === 'undefined' || studentId === 'null') return;
    socket.join(`student-${studentId}`);
    socket.join('room');
    if (!students.has(studentId)) {
      students.set(studentId, { name, status: 'Waiting', targetDia: null, targetLen: null, radii: null, socketId: socket.id });
    } else {
      students.get(studentId).socketId = socket.id;
      students.get(studentId).name = name;
    }
    if (roomActive && roomPin) {
      io.emit('student-joined', { studentId, name, status: students.get(studentId).status });
    }
    broadcastStudents();
  });

  socket.on('student-working', (data) => {
    const studentId = data && data.studentId ? String(data.studentId) : null;
    if (!studentId) return;
    updateStatus(studentId, 'Working');
    io.emit('student-working', { studentId, status: 'Working' });
  });

  socket.on('student-crashed', (data) => {
    const studentId = data && data.studentId ? String(data.studentId) : null;
    if (!studentId) return;
    updateStatus(studentId, 'Crashed');
    io.emit('student-crashed', { studentId, reason: data.reason || '' });
  });

  // Teacher assigns job to ONE student or ALL students
  socket.on('assign-job', (data) => {
    const studentId = data && data.studentId ? String(data.studentId) : null;
    const job = (data && data.job) ? data.job : {};
    const targetDia = job.targetDia ?? job.targetDiameter ?? data?.targetDia;
    const targetLen = job.targetLen ?? job.targetLength ?? data?.targetLen;

    const payload = { targetDia, targetLen };

    if (studentId && studentId !== 'all') {
      if (students.has(studentId)) {
        students.get(studentId).targetDia = targetDia;
        students.get(studentId).targetLen = targetLen;
        students.get(studentId).status = 'Working';
      }
      io.to(`student-${studentId}`).emit('job-assigned', payload);
      updateStatus(studentId, 'Working');
    } else {
      // No studentId / 'all' -> everyone in the room
      students.forEach((s) => { s.targetDia = targetDia; s.targetLen = targetLen; s.status = 'Working'; });
      io.emit('job-assigned', payload);
      io.emit('student-status-update-all', { status: 'Working' });
      broadcastStudents();
    }
  });

  // Student submits part
  socket.on('submit-part', (data) => {
    const studentId = data && data.studentId ? String(data.studentId) : null;
    const radii = data && (data.radii || data.workpiece_data) || null;
    if (!studentId) return;
    if (students.has(studentId)) students.get(studentId).radii = radii;
    updateStatus(studentId, 'Finished');
    io.emit('student-finished', { studentId, radii });
  });

  socket.on('student-finished', (data) => {
    const studentId = data && data.studentId ? String(data.studentId) : null;
    const radii = data && (data.radii || data.workpiece_data) || null;
    if (!studentId) return;
    if (students.has(studentId)) students.get(studentId).radii = radii;
    updateStatus(studentId, 'Finished');
    io.emit('student-finished', { studentId, radii });
  });

  socket.on('disconnect', () => {
    // Keep student in list (they may refresh) — just mark Working -> Waiting if needed
    // Do NOT remove, so dashboard doesn't flicker
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
