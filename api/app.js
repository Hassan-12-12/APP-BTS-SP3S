const E = process.env;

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
  const admin = E.ADMIN_CODE && b.code === E.ADMIN_CODE;
  if (!admin && (!E.APP_CODE || b.code !== E.APP_CODE)) return res.status(401).json({ erreur: "Code d'accès incorrect" });
  try {
    const qui = 'suivi?prenom=eq.' + encodeURIComponent(b.prenom || '');
    let out = { ok: true };
    if (b.action === 'charger') out = { cours: await base('cours?select=*&order=sous_bloc,cree&limit=1000'), suivi: (await base(qui))[0]?.data };
    else if (b.action === 'suivi') await base('suivi', 'POST', { prenom: b.prenom, data: b.data }, 'resolution=merge-duplicates');
    else if (b.action === 'supprimer') {
      if (!admin) return res.status(403).json({ erreur: 'Suppression réservée au propriétaire' });
      await base('cours?id=eq.' + Number(b.id), 'DELETE');
    } else if (b.action === 'ajouter') {
      const fiche = await ia(`Étudiant en BTS SP3S. À partir de ce cours uniquement, sans rien inventer, réponds en JSON :
{"resume":[""],"retenir":[""],"notions":[{"terme":"","definition":""}],"qcm":[{"question":"","choix":["","","",""],"bonne":0,"explication":""}]}
10 questions, "bonne" = position 0 à 3.
COURS :
${String(b.texte).slice(0, 60000)}`);
      await base('cours', 'POST', { sous_bloc: b.sous_bloc, titre: b.titre, fiche });
    } else if (b.action === 'cas') {
      out = await ia(`Crée un cas pratique d'entraînement BTS SP3S, ${b.bloc == 3 ? 'bloc 3 (politique de la structure et territoire) avec une note argumentée à rédiger' : 'bloc 4 (gestion), réponses trouvables dans les annexes'}. Appuie-toi sur les notions fournies. Les chiffres des annexes sont fictifs.
3 à 4 annexes dont au moins 2 avec un graphique. JSON :
{"contexte":"","annexes":[{"titre":"","texte":"","graphique":{"labels":[""],"valeurs":[0]}}],"consigne":""}
("graphique" : null si l'annexe n'en a pas)
NOTIONS :
${String(b.notions).slice(0, 20000)}`, 'gemini-3.5-flash');
    } else if (b.action === 'corriger') {
      out = await ia(`Corrige cette réponse d'un étudiant de BTS SP3S, avec bienveillance et exigence. N'invente aucune donnée. JSON :
{"reussi":[""],"manque":[""],"notions":[""],"structure":"conseil de rédaction","modele":"plan de réponse attendu"}
SUJET : ${JSON.stringify(b.sujet)}
RÉPONSE : ${String(b.reponse).slice(0, 15000)}`, 'gemini-3.5-flash');
    }
    res.json(out);
  } catch (e) {
    res.status(500).json({ erreur: e.message });
  }
};
