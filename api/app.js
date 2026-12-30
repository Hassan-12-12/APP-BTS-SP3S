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

async function ia(consigne, modele = 'gemini-3.5-flash-lite', essai = 1) {
  const host = 'https://generativelanguage.' + 'googleapis.com';
  const r = await fetch(`${host}/v1beta/models/${modele}:generateContent?key=${E.GEMINI_API_KEY}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: consigne }] }],
      generationConfig: { responseMimeType: 'application/json' }
    })
  });
  if ((r.status === 429 || r.status === 503) && essai === 1) {
    await new Promise(ok => setTimeout(ok, 5000));
    return ia(consigne, modele, 2);
  }
  const d = await r.json();
  if (!r.ok) throw new Error(d.error?.message || 'Erreur API Gemini');
  const t = (d.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
  try {
    return JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
  } catch (e) {
    throw new Error("Réponse de l'IA illisible, relance la génération");
  }
}

// Partage la place disponible entre tous les cours du bloc
async function memoire(bloc) {
  const lignes = await base(`cours?select=titre,fiche&sous_bloc=like.${bloc}.*&order=cree.desc&limit=1000`);
  const part = Math.floor(40000 / Math.max(1, lignes.length));
  return lignes.map(c => {
    const f = c.fiche || {};
    const texte = f.texte_source || JSON.stringify({ resume: f.resume, retenir: f.retenir, notions: f.notions });
    return `### ${c.titre}\n${texte.slice(0, Math.max(part, 800))}`;
  }).join('\n\n').slice(0, 45000);
}

module.exports = async (req, res) => {
  const b = req.body || {};
  const admin = E.ADMIN_CODE && b.code === E.ADMIN_CODE;
  if (!admin && (!E.APP_CODE || b.code !== E.APP_CODE)) return res.status(401).json({ erreur: "Code d'accès incorrect" });
  try {
    const qui = 'suivi?prenom=eq.' + encodeURIComponent(b.prenom || '');
    let out = { ok: true };

    if (b.action === 'charger') {
      const cours = await base('cours?select=*&order=sous_bloc,cree&limit=1000');
      // Les textes intégraux sont envoyés un par un (action "texte") pour ne pas dépasser la limite de Vercel
      for (const c of cours) {
        if (c.fiche?.texte_source) { c.fiche.a_texte = true; delete c.fiche.texte_source; }
      }
      out = { cours, suivi: (await base(qui))[0]?.data };

    } else if (b.action === 'texte') {
      const l = await base('cours?select=fiche&id=eq.' + Number(b.id));
      out = { texte: l[0]?.fiche?.texte_source || '' };

    } else if (b.action === 'suivi') {
      await base('suivi', 'POST', { prenom: b.prenom, data: b.data }, 'resolution=merge-duplicates');

    } else if (b.action === 'supprimer') {
      if (!admin) return res.status(403).json({ erreur: 'Suppression réservée au propriétaire' });
      await base('cours?id=eq.' + Number(b.id), 'DELETE');

    } else if (b.action === 'ajouter') {
      const texteSource = String(b.texte).slice(0, 60000);
      const gen = await ia(`Tu es un professeur expert en BTS SP3S. À partir de ce cours uniquement (sans rien inventer), crée une fiche de révision complète, très détaillée et pédagogique, en JSON :
{
 "introduction": "enjeu global du cours",
 "chapitres": [{"titre": "", "contenu": "explication complète en 4 à 6 phrases", "points_cles": [""]}],
 "retenir": ["principe à retenir pour l'examen"],
 "pieges": ["piège fréquent ou conseil de méthode"],
 "exemple_sp3s": "mise en situation dans une structure sanitaire ou sociale, présentée comme un exemple",
 "notions": [{"terme": "", "definition": ""}],
 "qcm": [{"question": "", "choix": ["", "", "", ""], "bonne": 0, "explication": ""}]
}
3 à 5 chapitres, au moins 8 notions, 10 questions ("bonne" = index de 0 à 3).
COURS :
${texteSource}`);
      const fiche = { ...gen, fichier_nom: b.titre, texte_source: texteSource };
      await base('cours', 'POST', { sous_bloc: b.sous_bloc, titre: b.titre, fiche });

    } else if (b.action === 'cas') {
      const bloc = Number(b.bloc) === 4 ? 4 : 3;
      const source = (await memoire(bloc)) || String(b.notions || '').slice(0, 25000);
      if (!source) throw new Error('Ajoute d’abord un cours dans ce bloc');
      out = await ia(`Crée un cas pratique complet d'entraînement niveau examen BTS SP3S, ${bloc === 3 ? 'bloc 3 (politique de la structure et territoire) avec une note argumentée structurée à rédiger' : 'bloc 4 (gestion), avec calculs ou analyses trouvables dans les annexes'}. Appuie-toi sur les cours fournis. Les chiffres des annexes sont fictifs mais réalistes.
3 à 4 annexes détaillées dont au moins 2 avec un graphique chiffré. JSON :
{"titre":"","contexte":"structure et situation en 5 à 6 lignes","annexes":[{"titre":"","texte":"","graphique":{"labels":[""],"valeurs":[0]}}],"consigne":""}
("graphique" : null si l'annexe n'en a pas)
COURS MÉMORISÉS :
${source}`, 'gemini-3.5-flash');

    } else if (b.action === 'corriger') {
      out = await ia(`Corrige cette copie d'un étudiant de BTS SP3S avec bienveillance, précision et exigence d'examen. N'invente aucune donnée absente du sujet. JSON :
{"note_estimee":"ex : 14/20","reussi":[""],"manque":[""],"notions":["notion à mobiliser"],"structure":"conseils de méthode et de rédaction","modele":"corrigé type rédigé"}
SUJET : ${JSON.stringify(b.sujet)}
COPIE : ${String(b.reponse).slice(0, 15000)}`, 'gemini-3.5-flash');
    }
    res.json(out);
  } catch (e) {
    res.status(500).json({ erreur: e.message });
  }
};

module.exports.config = { maxDuration: 60 };
