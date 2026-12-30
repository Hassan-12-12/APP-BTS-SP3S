const E = process.env;
const crypto = require('crypto');
const hash = s => crypto.createHash('sha256').update(String(s || '')).digest('hex');

async function base(chemin, method = 'GET', body, prefer) {
  const headers = { apikey: E.SUPABASE_KEY, 'content-type': 'application/json' };
  if (E.SUPABASE_KEY && E.SUPABASE_KEY.startsWith('eyJ')) headers.authorization = 'Bearer ' + E.SUPABASE_KEY;
  if (prefer) headers.prefer = prefer;
  const r = await fetch(`${E.SUPABASE_URL}/rest/v1/${chemin}`, { method, headers, body: body && JSON.stringify(body) });
  const t = await r.text();
  if (!r.ok) throw new Error('Base de données : ' + t);
  return t ? JSON.parse(t) : null;
}

async function ia(consigne, modele = 'gemini-3.5-flash-lite') {
  const host = 'https://generativelanguage.' + 'googleapis.com';
  const url = `${host}/v1beta/models/${modele}:generateContent?key=${E.GEMINI_API_KEY}`;
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: consigne }] }],
      generationConfig: { responseMimeType: 'application/json' }
    })
  });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error?.message || 'Erreur API Gemini');
  const t = d.candidates?.[0]?.content?.parts?.[0]?.text || '';
  return JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
}

module.exports = async (req, res) => {
  const b = req.body || {};
  const pseudo = String(b.prenom || '').trim().toLowerCase();
  const qui = 'suivi?prenom=eq.' + encodeURIComponent(pseudo);
  try {
    if (b.action === 'inscrire') {
      if (!E.APP_CODE || b.code !== E.APP_CODE) return res.status(401).json({ erreur: 'Code de la classe incorrect' });
      if (pseudo.length < 2 || String(b.mdp || '').length < 4) return res.status(400).json({ erreur: 'Identifiant (2 car. min) et mot de passe (4 car. min) requis' });
      const existe = await base(qui);
      if (existe && existe.length) return res.status(409).json({ erreur: 'Cet identifiant est déjà utilisé' });
      await base('suivi', 'POST', { prenom: pseudo, mdp: hash(b.mdp), data: { xp: 0, q: {}, min: {} } });
      return res.json({ ok: true });
    }

    const admin = E.ADMIN_CODE && b.mdp === E.ADMIN_CODE;
    const rows = await base(qui);
    const user = rows && rows[0];
    if (!admin) {
      if (!user || user.mdp !== hash(b.mdp)) return res.status(401).json({ erreur: 'Identifiant ou mot de passe incorrect' });
    }

    let out = { ok: true };
    if (b.action === 'charger') {
      out = { cours: await base('cours?select=*&order=sous_bloc,cree&limit=1000'), suivi: user?.data, admin };
    } else if (b.action === 'suivi') {
      await base('suivi', 'POST', { prenom: pseudo, mdp: user ? user.mdp : hash(b.mdp), data: b.data }, 'resolution=merge-duplicates');
    } else if (b.action === 'supprimer') {
      if (!admin) return res.status(403).json({ erreur: 'Suppression réservée au propriétaire' });
      await base('cours?id=eq.' + Number(b.id), 'DELETE');
    } else if (b.action === 'ajouter') {
      const texteSource = String(b.texte).slice(0, 60000);
      const gen = await ia(`Tu es un professeur expert en BTS SP3S. À partir de ce cours uniquement (sans rien inventer), crée une fiche de révision complète, très détaillée, pédagogique et structurée en JSON :
{
  "introduction": "Paragraphe clair présentant l'enjeu global du chapitre",
  "chapitres": [{"titre": "Titre de la partie", "contenu": "Explication détaillée et complète en 4 à 6 phrases avec mots-clés", "points_cles": ["Point précis 1", "Point précis 2"]}],
  "retenir": ["Règle ou principe fondamental 1", "Règle 2", "Règle 3"],
  "pieges": ["Erreur fréquente à l'examen 1", "Confusion classique 2"],
  "exemple_sp3s": "Mise en situation concrète dans une structure sanitaire ou sociale (CCAS, CPAM, EHPAD, association...)",
  "notions": [{"terme": "Concept ou sigle", "definition": "Définition complète et précise"}],
  "qcm": [{"question": "Question précise niveau BTS", "choix": ["Option A", "Option B", "Option C", "Option D"], "bonne": 0, "explication": "Justification détaillée de la bonne réponse"}]
}
Génère 3 à 5 chapitres bien développés, au moins 8 notions clés et 10 questions de QCM ("bonne" = index 0 à 3).
COURS :
${texteSource}`);
      const fiche = { ...gen, fichier_nom: b.titre, texte_source: texteSource };
      await base('cours', 'POST', { sous_bloc: b.sous_bloc, titre: b.titre, fiche });
    } else if (b.action === 'cas') {
      out = await ia(`Crée un cas pratique complet d'entraînement niveau examen BTS SP3S, ${b.bloc == 3 ? 'bloc 3 (politique de la structure et territoire) avec une note argumentée structurée à rédiger' : 'bloc 4 (gestion), avec calculs ou analyses trouvables dans les annexes'}. Appuie-toi sur les cours et notions fournis. Les chiffres des annexes sont fictifs mais réalistes.
3 à 4 annexes détaillées dont au moins 2 avec un graphique chiffré. JSON :
{"titre":"Titre professionnel du cas","contexte":"Présentation détaillée de la structure et de la situation (5-6 lignes)","annexes":[{"titre":"","texte":"","graphique":{"labels":[""],"valeurs":[0]}}],"consigne":"Consigne précise et méthodologique"}
("graphique" : null si l'annexe n'en a pas)
COURS ET NOTIONS MÉMORISÉS :
${String(b.notions).slice(0, 25000)}`, 'gemini-3.5-flash');
    } else if (b.action === 'corriger') {
      out = await ia(`Corrige cette copie d'un étudiant de BTS SP3S, avec bienveillance, précision et exigence d'examen. N'invente aucune donnée absente du sujet. JSON :
{"note_estimee":"Ex: 14/20","reussi":["Point fort 1"],"manque":["Élément oublié 1"],"notions":["Notion SP3S à mobiliser"],"structure":"Conseils détaillés sur la méthodologie et la rédaction","modele":"Proposition complète et rédigée de corrigé type"}
SUJET : ${JSON.stringify(b.sujet)}
RÉPONSE DE L'ÉTUDIANT : ${String(b.reponse).slice(0, 15000)}`, 'gemini-3.5-flash');
    }
    res.json(out);
  } catch (e) {
    res.status(500).json({ erreur: e.message });
  }
};
