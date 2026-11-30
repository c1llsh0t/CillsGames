// Firebase-Backend (Auth + Firestore). Alle Datenbankzugriffe der App laufen über diese Datei.
// Die Firestore-Regeln (firestore.rules) prüfen auf dem Server, dass niemand fremde Daten ändert.
import { firebaseConfig } from '../firebase-config.js';
import { nameToEmail, nameKey, makeResetCode } from '../util.js';

const SDK = new URL('../../vendor/firebase/', import.meta.url).href;

export async function createFirebaseBackend({ emulator = null } = {}) {
  const [{ initializeApp }, A, F] = await Promise.all([
    import(SDK + 'firebase-app.js'),
    import(SDK + 'firebase-auth.js'),
    import(SDK + 'firebase-firestore.js'),
  ]);

  const app = initializeApp(firebaseConfig);
  const auth = A.getAuth(app);
  const db = F.getFirestore(app);
  if (emulator) {
    A.connectAuthEmulator(auth, `http://${emulator.host}:${emulator.authPort}`, { disableWarnings: true });
    F.connectFirestoreEmulator(db, emulator.host, emulator.firestorePort);
  }

  const d = (...path) => F.doc(db, ...path);
  const col = (name) => F.collection(db, name);
  const docsOf = (snap) => snap.docs.map((s) => ({ id: s.id, ...s.data() }));

  function publicProfile(user) {
    const top = Object.values(user.highscores || {}).reduce((a, b) => Math.max(a, Number(b) || 0), 0);
    return {
      name: user.name,
      stars: user.stars || 0,
      points: user.points || 0,
      gamesPlayed: user.gamesPlayed || 0,
      topScore: top,
      equipped: user.equipped || {},
    };
  }

  /** Welche Login-Adresse gehört zu diesem Namen? (nach einem Passwort-Reset eine neue) */
  async function loginEmail(name) {
    try {
      const snap = await F.getDoc(d('logins', nameKey(name)));
      if (snap.exists()) return snap.data().email;
    } catch { /* dann Standard-Adresse */ }
    return nameToEmail(name);
  }

  return {
    kind: 'firebase',

    onAuthChange(cb) {
      return A.onAuthStateChanged(auth, (u) => cb(u ? { uid: u.uid, displayName: u.displayName, email: u.email } : null));
    },

    async register(name, password) {
      const cred = await A.createUserWithEmailAndPassword(auth, nameToEmail(name), password);
      try { await A.updateProfile(cred.user, { displayName: name }); } catch { /* nicht kritisch */ }
      return cred.user.uid;
    },

    async login(name, password) {
      const cred = await A.signInWithEmailAndPassword(auth, await loginEmail(name), password);
      return cred.user.uid;
    },

    // ── Passwort zurücksetzen ──
    // Firebase lässt im Gratis-Plan nur den Besitzer selbst sein Passwort ändern. Darum:
    // 1. Admin erstellt einen geheimen Code (resets/{code}) mit einer Kopie des Spielstands.
    // 2. Der Spieler löst ihn ein: Es entsteht ein neues Login mit neuem Passwort, der Spielstand
    //    wird übernommen und logins/{name} zeigt ab jetzt auf das neue Login. Der Code wird gelöscht.
    async createPasswordReset(user, role) {
      const { id, ...data } = user;
      const code = makeResetCode();
      const b = F.writeBatch(db);
      b.set(d('resets', code), { key: nameKey(data.name), name: data.name, oldUid: id, user: data, role: role || null, createdAt: Date.now() });
      b.delete(d('users', id));
      b.delete(d('leaderboard', id));
      if (role) b.delete(d('roles', id));
      await b.commit();
      return code;
    },

    async listPasswordResets() {
      return docsOf(await F.getDocs(col('resets')));
    },

    /** Reset zurücknehmen: Spielstand wieder unter dem alten Konto speichern. */
    async cancelPasswordReset(code) {
      const snap = await F.getDoc(d('resets', code));
      if (!snap.exists()) return;
      const R = snap.data();
      const b = F.writeBatch(db);
      b.set(d('users', R.oldUid), R.user);
      b.set(d('leaderboard', R.oldUid), publicProfile(R.user));
      if (R.role) b.set(d('roles', R.oldUid), { role: R.role, name: R.name });
      b.delete(d('resets', code));
      await b.commit();
    },

    async redeemPasswordReset(name, code, newPassword) {
      const key = nameKey(name);
      const snap = await F.getDoc(d('resets', code));
      if (!snap.exists() || snap.data().key !== key) throw Object.assign(new Error('reset'), { code: 'reset/invalid' });
      const R = snap.data();
      const email = `${key}+r${Date.now().toString(36)}@cillsgames.local`;
      const cred = await A.createUserWithEmailAndPassword(auth, email, newPassword);
      try {
        try { await A.updateProfile(cred.user, { displayName: R.name }); } catch { /* nicht kritisch */ }
        const uid = cred.user.uid;
        const b = F.writeBatch(db);
        b.set(d('logins', key), { email, uid, code });
        b.set(d('users', uid), R.user);
        b.set(d('leaderboard', uid), publicProfile(R.user));
        if (R.role) b.set(d('roles', uid), { role: R.role, name: R.name });
        b.delete(d('resets', code));
        await b.commit();
        return uid;
      } catch (e) {
        // Neues Login wieder entfernen, damit kein leeres Konto übrig bleibt
        try { await cred.user.delete(); } catch { /* egal */ }
        try { await A.signOut(auth); } catch { /* egal */ }
        throw e;
      }
    },

    logout: () => A.signOut(auth),

    async changePassword(oldPassword, newPassword) {
      const user = auth.currentUser;
      if (!user) throw new Error('Nicht eingeloggt');
      const cred = A.EmailAuthProvider.credential(user.email, oldPassword);
      await A.reauthenticateWithCredential(user, cred);
      await A.updatePassword(user, newPassword);
    },

    async getUser(uid) {
      const snap = await F.getDoc(d('users', uid));
      return snap.exists() ? snap.data() : null;
    },

    /** Speichert Benutzer + öffentliches Ranglisten-Profil atomar (beides oder nichts). */
    async saveUser(uid, user) {
      const batch = F.writeBatch(db);
      batch.set(d('users', uid), user, { merge: true });
      batch.set(d('leaderboard', uid), publicProfile(user), { merge: true });
      await batch.commit();
    },

    async getRole(uid) {
      try {
        const snap = await F.getDoc(d('roles', uid));
        return snap.exists() ? snap.data().role || null : null;
      } catch { return null; }
    },

    /** Nur die Besitzer-Konten (siehe firebase-config.js) dürfen das. Die Regeln prüfen es auf dem Server. */
    async claimOwnerAdmin(uid, name) {
      await F.setDoc(d('roles', uid), { role: 'admin', name });
    },

    async getLeaderboard(max = 50) {
      const snap = await F.getDocs(F.query(col('leaderboard'), F.orderBy('stars', 'desc'), F.limit(max)));
      return docsOf(snap);
    },

    async getPublicProfile(uid) {
      const snap = await F.getDoc(d('leaderboard', uid));
      return snap.exists() ? { id: uid, ...snap.data() } : null;
    },

    // ── Admin / Leiter ──
    async listUsers() {
      return docsOf(await F.getDocs(col('users')));
    },

    async staffUpdateUser(uid, fields) {
      const ref = d('users', uid);
      const current = (await F.getDoc(ref)).data();
      if (!current) throw Object.assign(new Error('Spieler nicht gefunden'), { code: 'not-found' });
      const merged = { ...current, ...fields };
      const batch = F.writeBatch(db);
      batch.update(ref, fields);
      batch.set(d('leaderboard', uid), publicProfile(merged), { merge: true });
      await batch.commit();
      return merged;
    },

    async deleteUser(uid) {
      const batch = F.writeBatch(db);
      batch.delete(d('users', uid));
      batch.delete(d('leaderboard', uid));
      batch.delete(d('roles', uid));
      await batch.commit();
    },

    async listRoles() {
      return docsOf(await F.getDocs(col('roles')));
    },

    async setRole(uid, role, name) {
      if (role) await F.setDoc(d('roles', uid), { role, name });
      else await F.deleteDoc(d('roles', uid));
    },

    async addFeedback(entry) {
      await F.addDoc(col('feedbacks'), entry);
    },
    async listFeedback() {
      const snap = await F.getDocs(F.query(col('feedbacks'), F.orderBy('ts', 'desc'), F.limit(100)));
      return docsOf(snap);
    },
    async deleteFeedback(id) {
      await F.deleteDoc(d('feedbacks', id));
    },

    async getVoucher(code) {
      const snap = await F.getDoc(d('vouchers', code));
      return snap.exists() ? snap.data() : null;
    },
    async listVouchers() {
      return docsOf(await F.getDocs(col('vouchers')));
    },
    async createVoucher(code, item) {
      await F.setDoc(d('vouchers', code), { item, createdAt: Date.now() });
    },
    async deleteVoucher(code) {
      await F.deleteDoc(d('vouchers', code));
    },

    async addStaffLog(entry) {
      await F.addDoc(col('staffLog'), entry);
    },
    async listStaffLog() {
      const snap = await F.getDocs(F.query(col('staffLog'), F.orderBy('ts', 'desc'), F.limit(100)));
      return docsOf(snap);
    },
    async deleteStaffLog(id) {
      await F.deleteDoc(d('staffLog', id));
    },
  };
}
