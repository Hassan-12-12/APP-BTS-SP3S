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

async function ia(consigne, modele = 'gemini-3.5-flash-lite', essai = 1) {
  const host = 'https://generativelanguage.' + 'googleapis.com';
  const r = await fetch(`${host}/v1beta/models/${modele}:generateContent?key=${E.GEMINI_API_KEY}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ contents: [{ parts: [{ text: consigne }] }], generationConfig: { responseMimeType: 'application/json' } })
  });
  if ((r.status === 429 || r.status === 503) && essai === 1) {
    await new Promise(ok => setTimeout(ok, 5000));
    return ia(consigne, modele, 2);
  }
  const d = await r.json();
  if (!r.ok) throw new Error(d.error?.message || 'Erreur API Gemini');
  const t = (d.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
  try { return JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)); }
  catch (e) { throw new Error("Réponse de l'IA illisible, relance la demande"); }
}

// Un cours privé n'est visible que par la personne qui l'a déposé
const visible = (c, pseudo) => !c.fiche?.prive || c.fiche.auteur === pseudo;

// Texte des cours visibles, en partageant la place entre eux
async function memoire(pseudo, filtre, max = 45000) {
  const lignes = (await base(`cours?select=titre,fiche${filtre}&order=cree.desc&limit=1000`)).filter(c => visible(c, pseudo));
  const part = Math.max(800, Math.floor(max / Math.max(1, lignes.length)));
  return lignes.map(c => `### ${c.titre}\n${(c.fiche.texte_source || JSON.stringify(c.fiche)).slice(0, part)}`).join('\n\n').slice(0, max);
}

const FORMAT_CAS = `JSON :
{"titre":"","contexte":"structure et situation en 5 à 6 lignes","annexes":[{"titre":"","texte":"","graphique":{"labels":[""],"valeurs":[0]}}],"consigne":""}
("graphique" : null si l'annexe n'en a pas)`;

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

    const admin = Boolean(E.ADMIN_CODE && b.mdp === E.ADMIN_CODE);
    const user = (await base(qui))?.[0];
    if (!pseudo || (!admin && (!user || user.mdp !== hash(b.mdp)))) return res.status(401).json({ erreur: 'Identifiant ou mot de passe incorrect' });

    let out = { ok: true };
    if (b.action === 'charger') {
      const cours = (await base('cours?select=*&order=sous_bloc,cree&limit=1000')).filter(c => visible(c, pseudo));
      for (const c of cours) {
        if (c.fiche?.texte_source) { c.fiche.a_texte = true; delete c.fiche.texte_source; }
      }
      out = { cours, suivi: user?.data, admin };

    } else if (b.action === 'texte') {
      const c = (await base('cours?select=fiche&id=eq.' + Number(b.id)))[0];
      if (!c || !visible(c, pseudo)) return res.status(403).json({ erreur: 'Cours non accessible' });
      out = { texte: c.fiche.texte_source || '' };

    } else if (b.action === 'suivi') {
      await base('suivi', 'POST', { prenom: pseudo, mdp: user ? user.mdp : hash(b.mdp), data: b.data }, 'resolution=merge-duplicates');

    } else if (b.action === 'supprimer') {
      const c = (await base('cours?select=fiche&id=eq.' + Number(b.id)))[0];
      const sien = c?.fiche?.prive && c.fiche.auteur === pseudo;
      if (!sien && !(admin && c && visible(c, pseudo))) return res.status(403).json({ erreur: 'Suppression réservée au propriétaire' });
      await base('cours?id=eq.' + Number(b.id), 'DELETE');

    } else if (b.action === 'ajouter') {
      const texteSource = String(b.texte).slice(0, 60000);
      const demande = String(b.consigne || '').slice(0, 2000);
      const anglais = b.sous_bloc === 'AN'
        ? "Ce cours est en anglais : écris les explications en français, mets dans \"notions\" le vocabulaire (terme en anglais, traduction et sens en français) et termine les chapitres par des questions d'oral probables en anglais."
        : '';
      const gen = await ia(`Tu es un professeur expert en BTS SP3S. À partir de ce cours uniquement (sans rien inventer), crée une fiche de révision complète et pédagogique en JSON :
{"introduction":"","chapitres":[{"titre":"","contenu":"4 à 6 phrases","points_cles":[""]}],"retenir":[""],"pieges":[""],"exemple_sp3s":"","notions":[{"terme":"","definition":""}],"qcm":[{"question":"","choix":["","","",""],"bonne":0,"explication":""}]}
3 à 5 chapitres, au moins 8 notions, 10 questions ("bonne" = index 0 à 3).
${anglais}
${demande ? "Ce que l'étudiant doit travailler (à respecter en priorité) : " + demande : ''}
COURS :
${texteSource}`);
      const fiche = { ...gen, fichier_nom: b.titre, texte_source: texteSource, consigne: demande, prive: Boolean(b.prive), auteur: pseudo };
      await base('cours', 'POST', { sous_bloc: b.sous_bloc, titre: b.titre, fiche });

    } else if (b.action === 'cas') {
      const bloc = Number(b.bloc) === 4 ? 4 : 3;
      const source = await memoire(pseudo, `&sous_bloc=like.${bloc}.*`);
      if (!source) throw new Error('Ajoute d’abord un cours dans ce bloc');
      out = await ia(`Crée un cas pratique d'entraînement niveau examen BTS SP3S, ${bloc === 3 ? 'bloc 3 (politique de la structure et territoire) avec une note argumentée à rédiger' : "bloc 4 (gestion), sous la forme d'un exercice de comptabilité avec des tableaux chiffrés en annexes et des calculs détaillés à effectuer"}. Appuie-toi sur les cours fournis. Les chiffres sont fictifs mais cohérents. 3 à 4 annexes dont au moins 2 avec un graphique.
${FORMAT_CAS}
COURS :
${source}`, 'gemini-3.5-flash');

    } else if (b.action === 'mise') {
      const source = await memoire(pseudo, '&sous_bloc=eq.1.4');
      if (!source) throw new Error('Ajoute d’abord un cours dans la compétence 1.4');
      out = await ia(`Crée une mise en situation professionnelle BTS SP3S, compétence 1.4 (relation client et fidélisation) : 45 minutes de préparation puis un oral de 10 minutes questions incluses. Entreprise fictive du secteur sanitaire ou social (par exemple aide à domicile), 4 annexes chiffrées et cohérentes dont au moins 2 avec un graphique. La consigne demande de présenter l'entreprise, d'analyser les annexes et de proposer des actions de relation client et de fidélisation justifiées par le cours.
${FORMAT_CAS}
COURS :
${source}`, 'gemini-3.5-flash');

    } else if (b.action === 'jury') {
      out = await ia(`Tu es jury de BTS SP3S. D'après ce sujet et les notes de l'étudiant, pose 4 questions d'oral courtes, de la plus simple à la plus exigeante. JSON : {"questions":[""]}
SUJET : ${JSON.stringify(b.sujet)}
NOTES : ${String(b.reponse).slice(0, 8000)}`);

    } else if (b.action === 'corriger') {
      out = await ia(`Corrige ce travail d'un étudiant de BTS SP3S avec bienveillance et exigence. N'invente aucune donnée absente du sujet. ${b.oral ? "Ce sont les notes d'un oral de 10 minutes : juge le plan, le contenu et la faisabilité dans le temps, pas l'expression orale que tu n'as pas entendue." : ''} JSON :
{"note_estimee":"ex : 14/20","reussi":[""],"manque":[""],"notions":[""],"structure":"conseils de méthode","modele":"corrigé type rédigé"}
SUJET : ${JSON.stringify(b.sujet)}
TRAVAIL : ${String(b.reponse).slice(0, 15000)}`, 'gemini-3.5-flash');

    } else if (b.action === 'chat') {
      const source = await memoire(pseudo, '', 30000);
      out = await ia(`Tu aides un étudiant de BTS SP3S. Réponds en français, clairement. Appuie-toi d'abord sur ses cours. S'ils ne suffisent pas, utilise tes connaissances et dis-le. Tu n'as pas accès à internet : pour une date, un chiffre ou une loi récente, conseille de vérifier.
JSON : {"reponse":"","source":"cours | connaissances générales | les deux"}
COURS :
${source}
ÉCHANGES PRÉCÉDENTS : ${JSON.stringify((b.historique || []).slice(-6))}
QUESTION : ${String(b.question).slice(0, 2000)}`);
    }
    res.json(out);
  } catch (e) {
    res.status(500).json({ erreur: e.message });
  }
};

module.exports.config = { maxDuration: 60 };
