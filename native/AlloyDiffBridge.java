import com.google.gson.Gson;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import edu.mit.csail.sdg.alloy4.A4Reporter;
import edu.mit.csail.sdg.alloy4.ConstList;
import edu.mit.csail.sdg.alloy4.Err;
import edu.mit.csail.sdg.alloy4.Pair;
import edu.mit.csail.sdg.alloy4.Pos;
import edu.mit.csail.sdg.alloy4.Version;
import edu.mit.csail.sdg.ast.Assert;
import edu.mit.csail.sdg.ast.Attr;
import edu.mit.csail.sdg.ast.Command;
import edu.mit.csail.sdg.ast.CommandScope;
import edu.mit.csail.sdg.ast.Decl;
import edu.mit.csail.sdg.ast.Expr;
import edu.mit.csail.sdg.ast.ExprBinary;
import edu.mit.csail.sdg.ast.ExprCall;
import edu.mit.csail.sdg.ast.ExprConstant;
import edu.mit.csail.sdg.ast.ExprHasName;
import edu.mit.csail.sdg.ast.ExprITE;
import edu.mit.csail.sdg.ast.ExprLet;
import edu.mit.csail.sdg.ast.ExprList;
import edu.mit.csail.sdg.ast.ExprQt;
import edu.mit.csail.sdg.ast.ExprUnary;
import edu.mit.csail.sdg.ast.ExprVar;
import edu.mit.csail.sdg.ast.Func;
import edu.mit.csail.sdg.ast.Sig;
import edu.mit.csail.sdg.ast.VisitReturn;
import edu.mit.csail.sdg.parser.CompModule;
import edu.mit.csail.sdg.parser.CompUtil;
import edu.mit.csail.sdg.parser.Macro;
import edu.mit.csail.sdg.parser.MarkdownHandler;
import edu.mit.csail.sdg.translator.A4Options;
import edu.mit.csail.sdg.translator.A4Solution;
import edu.mit.csail.sdg.translator.TranslateAlloyToKodkod;
import kodkod.engine.satlab.SATFactory;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;

/**
 * Clean-room Alloy 6 semantic diff bridge supporting:
 *   Tier A: command-outcome diff
 *   Tier B: shared-vocabulary semantic diff (model, command, predicate, assertion)
 *   Tier C: vocabulary-merge semantic diff (closed-world & projection, Alloy 6 var/temporal, util/ordering)
 *   Witness explanation via labeled conjunct evaluation.
 */
public final class AlloyDiffBridge {
    private static final Gson JSON = new Gson();

    private CompModule baseMod;
    private CompModule targetMod;
    private String baseRoot;
    private String targetRoot;
    private final Map<String, String> baseSources = new LinkedHashMap<>();
    private final Map<String, String> targetSources = new LinkedHashMap<>();

    private A4Solution lastSolution;
    private List<Func> lastFuncs = Collections.emptyList();
    private Map<String, String> lastSources = Collections.emptyMap();
    private List<LabeledConstraint> lastConstraints = Collections.emptyList();

    private static final class LabeledConstraint {
        final String label;
        final String side;
        final String filename;
        final int line;
        final Expr expr;

        LabeledConstraint(String label, String side, Pos pos, Expr expr) {
            this.label = label;
            this.side = side;
            this.filename = pos != null && pos.filename != null ? pos.filename : "";
            this.line = pos != null ? pos.y : 0;
            this.expr = expr;
        }
    }

    public static void main(String[] args) throws Exception {
        PrintStream protocol = System.out;
        System.setOut(System.err);
        AlloyDiffBridge bridge = new AlloyDiffBridge();
        BufferedReader input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        for (String line; (line = input.readLine()) != null;) {
            Map<String, Object> response = new LinkedHashMap<>();
            try {
                JsonObject request = JSON.fromJson(line, JsonObject.class);
                response.put("id", request.get("id").getAsString());
                response.put("ok", true);
                response.put("data", bridge.request(request));
            } catch (Throwable error) {
                response.put("ok", false);
                response.put("error", error.toString());
                if (error instanceof Err) {
                    Pos pos = ((Err) error).pos;
                    response.put("location", location("diagnostic", pos));
                }
            }
            protocol.println(JSON.toJson(response));
            protocol.flush();
        }
    }

    private Object request(JsonObject req) throws Exception {
        String action = req.get("action").getAsString();
        switch (action) {
            case "diff.load": return diffLoad(req.get("baseRoot").getAsString(), req.get("targetRoot").getAsString());
            case "diff.outcomes": return diffOutcomes(req);
            case "diff.run": return diffRun(req);
            case "diff.next": return diffNext();
            case "diff.explain": return diffExplain();
            default: throw new IllegalArgumentException("Unsupported diff action: " + action);
        }
    }

    private static CompModule parseFile(String root, Map<String, String> sources) throws Exception {
        sources.clear();
        if (root.toLowerCase(Locale.ROOT).endsWith(".md") && MarkdownHandler.strip(Files.readString(Path.of(root))).isBlank()) {
            throw new IllegalArgumentException("No Alloy code found in Markdown model: " + root);
        }
        return CompUtil.parseEverything_fromFile(A4Reporter.NOP, sources, root);
    }

    private Map<String, Object> diffLoad(String basePath, String targetPath) throws Exception {
        if (!Version.version().startsWith("6.")) throw new IllegalArgumentException("Alloy 6 is required; found " + Version.version());
        this.lastSolution = null;
        this.lastConstraints = Collections.emptyList();
        this.baseRoot = basePath;
        this.targetRoot = targetPath;
        this.baseMod = parseFile(basePath, baseSources);
        this.targetMod = parseFile(targetPath, targetSources);

        boolean sharedVocab = isSharedVocabulary(baseMod, targetMod);
        List<Map<String, Object>> cmds = new ArrayList<>();
        for (Command c : targetMod.getAllCommands()) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("label", c.label);
            m.put("check", c.check);
            m.put("description", c.toString());
            m.put("line", c.pos.y);
            cmds.add(m);
        }
        List<String> preds = new ArrayList<>();
        for (Func f : targetMod.getAllFunc()) {
            if (f.isPred && !f.label.contains("$")) preds.add(cleanLabel(f.label));
        }
        List<String> asserts = new ArrayList<>();
        for (Assert a : targetMod.getAllAssertions()) asserts.add(a.label);

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("version", Version.version());
        out.put("sharedVocabulary", sharedVocab);
        out.put("commands", cmds);
        out.put("predicates", preds);
        out.put("assertions", asserts);
        return out;
    }

    /** Tier A: match commands by label or (check, description) and compare outcomes across base and target. */
    private Map<String, Object> diffOutcomes(JsonObject req) throws Exception {
        requireLoaded();
        String solverName = req.has("solver") && !req.get("solver").isJsonNull() ? req.get("solver").getAsString() : "sat4j";
        A4Options opts = new A4Options();
        opts.solver = SATFactory.get(solverName);

        List<Command> baseCmds = new ArrayList<>(baseMod.getAllCommands());
        List<Command> targetCmds = new ArrayList<>(targetMod.getAllCommands());
        Set<Integer> matchedBase = new HashSet<>();
        List<Map<String, Object>> outcomes = new ArrayList<>();

        for (Command tc : targetCmds) {
            int bi = findMatchingCommand(tc, baseCmds, matchedBase);
            Command bc = bi >= 0 ? baseCmds.get(bi) : null;
            if (bi >= 0) matchedBase.add(bi);

            String targetOutcome = null;
            String baseOutcome = null;
            String witnessXml = null;

            opts.originalFilename = targetRoot;
            A4Solution tSol = TranslateAlloyToKodkod.execute_command(A4Reporter.NOP, targetMod.getAllReachableSigs(), tc, opts);
            targetOutcome = outcomeLabel(tSol, tc.check);

            A4Solution bSol = null;
            if (bc != null) {
                opts.originalFilename = baseRoot;
                bSol = TranslateAlloyToKodkod.execute_command(A4Reporter.NOP, baseMod.getAllReachableSigs(), bc, opts);
                baseOutcome = outcomeLabel(bSol, bc.check);
            }

            String classification;
            if (bc == null) {
                classification = "added";
            } else if (tc.check) {
                if ("no-counterexample".equals(baseOutcome) && "counterexample".equals(targetOutcome)) classification = "regression";
                else if ("counterexample".equals(baseOutcome) && "no-counterexample".equals(targetOutcome)) classification = "fix";
                else classification = "unchanged";
            } else {
                if ("example".equals(baseOutcome) && "no-instance".equals(targetOutcome)) classification = "possibly-overconstrained";
                else classification = "unchanged";
            }

            if (tSol.satisfiable()) {
                witnessXml = toXml(tSol, targetMod.getAllFunc(), targetSources);
            } else if (bSol != null && bSol.satisfiable()) {
                witnessXml = toXml(bSol, baseMod.getAllFunc(), baseSources);
            }

            Map<String, Object> row = new LinkedHashMap<>();
            row.put("label", tc.label);
            row.put("check", tc.check);
            if (baseOutcome != null) row.put("baseOutcome", baseOutcome);
            row.put("targetOutcome", targetOutcome);
            if (bc != null) row.put("baseScope", scopeString(bc));
            row.put("targetScope", scopeString(tc));
            row.put("classification", classification);
            if (witnessXml != null) row.put("witnessXml", witnessXml);
            outcomes.add(row);
        }

        for (int i = 0; i < baseCmds.size(); i++) {
            if (matchedBase.contains(i)) continue;
            Command bc = baseCmds.get(i);
            opts.originalFilename = baseRoot;
            A4Solution bSol = TranslateAlloyToKodkod.execute_command(A4Reporter.NOP, baseMod.getAllReachableSigs(), bc, opts);
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("label", bc.label);
            row.put("check", bc.check);
            row.put("baseOutcome", outcomeLabel(bSol, bc.check));
            row.put("baseScope", scopeString(bc));
            row.put("classification", "removed");
            if (bSol.satisfiable()) row.put("witnessXml", toXml(bSol, baseMod.getAllFunc(), baseSources));
            outcomes.add(row);
        }

        Map<String, Object> res = new LinkedHashMap<>();
        res.put("version", Version.version());
        res.put("outcomes", outcomes);
        return res;
    }

    /** Tiers B & C: semantic diff across model, command, predicate, or assertion levels. */
    private Map<String, Object> diffRun(JsonObject req) throws Exception {
        requireLoaded();
        String requestedTier = req.has("tier") && !req.get("tier").isJsonNull() ? req.get("tier").getAsString() : "auto";
        String mode = req.has("mode") && !req.get("mode").isJsonNull() ? req.get("mode").getAsString() : "both";
        String level = req.has("level") && !req.get("level").isJsonNull() ? req.get("level").getAsString() : "model";
        String targetName = req.has("target") && !req.get("target").isJsonNull() ? req.get("target").getAsString() : "";
        String vocabulary = req.has("vocabulary") && !req.get("vocabulary").isJsonNull() ? req.get("vocabulary").getAsString() : "closed";
        String solverName = req.has("solver") && !req.get("solver").isJsonNull() ? req.get("solver").getAsString() : "sat4j";
        int overallScope = req.has("scope") && req.get("scope").isJsonPrimitive() && req.get("scope").getAsJsonPrimitive().isNumber()
            ? req.get("scope").getAsInt() : 4;
        int maxSteps = req.has("steps") && req.get("steps").isJsonPrimitive() && req.get("steps").getAsJsonPrimitive().isNumber()
            ? req.get("steps").getAsInt() : 10;

        boolean shared = isSharedVocabulary(baseMod, targetMod);
        String tier;
        if ("B".equalsIgnoreCase(requestedTier)) {
            if (!shared) throw new IllegalArgumentException("Tier B requires identical signature/field declarations across base and target");
            tier = "B";
        } else if ("C".equalsIgnoreCase(requestedTier)) {
            tier = "C";
        } else {
            tier = shared ? "B" : "C";
        }

        MergedProblem problem = "B".equals(tier)
            ? buildTierB(level, targetName, overallScope, maxSteps)
            : buildTierC(level, targetName, vocabulary, overallScope, maxSteps);

        A4Options opts = new A4Options();
        opts.solver = SATFactory.get(solverName);
        opts.originalFilename = targetRoot;

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("version", Version.version());
        out.put("tier", tier);
        out.put("level", level);
        out.put("target", targetName);
        out.put("vocabulary", vocabulary);
        out.put("scope", problem.scopeDescription);
        out.put("solver", solverName);
        out.put("bitwidth", problem.bitwidth);
        out.put("steps", problem.stepsDescription);
        out.put("vocabularyOrigin", problem.vocabularyOrigin);

        List<LabeledConstraint> allLabeled = new ArrayList<>();
        allLabeled.addAll(problem.baseConstraints);
        allLabeled.addAll(problem.targetConstraints);

        if ("both".equals(mode)) {
            // Solve target-only (c_t && !c_b) and base-only (c_b && !c_t)
            Expr tOnlyFormula = problem.targetFormula.and(problem.baseFormula.not());
            Expr bOnlyFormula = problem.baseFormula.and(problem.targetFormula.not());
            if (problem.quantDecls != null && !problem.quantDecls.isEmpty()) {
                tOnlyFormula = ExprQt.Op.SOME.make(Pos.UNKNOWN, Pos.UNKNOWN, problem.quantDecls, tOnlyFormula);
                bOnlyFormula = ExprQt.Op.SOME.make(Pos.UNKNOWN, Pos.UNKNOWN, problem.quantDecls, bOnlyFormula);
            }

            Command tCmd = problem.makeCommand("target_only", tOnlyFormula);
            Command bCmd = problem.makeCommand("base_only", bOnlyFormula);
            A4Solution tSol = TranslateAlloyToKodkod.execute_command(A4Reporter.NOP, problem.sigs, tCmd, opts);
            A4Solution bSol = TranslateAlloyToKodkod.execute_command(A4Reporter.NOP, problem.sigs, bCmd, opts);

            String tStatus = tSol.satisfiable() ? "sat" : "unsat";
            String bStatus = bSol.satisfiable() ? "sat" : "unsat";
            String direction;
            if (!bSol.satisfiable() && !tSol.satisfiable()) direction = "unknown"; // bounded: no distinguishing instance in scope
            else if (bSol.satisfiable() && !tSol.satisfiable()) direction = "stronger"; // specialization
            else if (!bSol.satisfiable() && tSol.satisfiable()) direction = "weaker"; // generalization
            else direction = "incomparable";

            out.put("baseOnly", bStatus);
            out.put("targetOnly", tStatus);
            out.put("direction", direction);

            A4Solution witness = tSol.satisfiable() ? tSol : (bSol.satisfiable() ? bSol : null);
            if (witness != null) {
                this.lastSolution = witness;
                this.lastFuncs = problem.funcs;
                this.lastSources = problem.sources;
                this.lastConstraints = allLabeled;
                out.put("witnessSide", tSol.satisfiable() ? "target" : "base");
                out.put("witnessXml", toXml(witness, problem.funcs, problem.sources));
                out.put("violated", evaluateViolated(witness, allLabeled));
            }
            return out;
        }

        Expr query;
        if ("target-only".equals(mode)) query = problem.targetFormula.and(problem.baseFormula.not());
        else if ("base-only".equals(mode)) query = problem.baseFormula.and(problem.targetFormula.not());
        else if ("common".equals(mode)) query = problem.baseFormula.and(problem.targetFormula);
        else if ("equiv".equals(mode)) query = problem.baseFormula.iff(problem.targetFormula).not();
        else throw new IllegalArgumentException("Unknown mode: " + mode);

        if (problem.quantDecls != null && !problem.quantDecls.isEmpty()) {
            query = ExprQt.Op.SOME.make(Pos.UNKNOWN, Pos.UNKNOWN, problem.quantDecls, query);
        }

        Command cmd = problem.makeCommand(mode, query);
        A4Solution sol = TranslateAlloyToKodkod.execute_command(A4Reporter.NOP, problem.sigs, cmd, opts);
        out.put("mode", mode);
        out.put("satisfiable", sol.satisfiable());
        if (sol.satisfiable()) {
            this.lastSolution = sol;
            this.lastFuncs = problem.funcs;
            this.lastSources = problem.sources;
            this.lastConstraints = allLabeled;
            out.put("witnessXml", toXml(sol, problem.funcs, problem.sources));
            out.put("violated", evaluateViolated(sol, allLabeled));
        }
        return out;
    }

    private Map<String, Object> diffNext() throws Exception {
        if (lastSolution == null || !lastSolution.satisfiable()) throw new IllegalStateException("No active witness solution");
        A4Solution next = lastSolution.next();
        if (!next.satisfiable()) return Map.of("outcome", "exhausted");
        lastSolution = next;
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("outcome", "witness");
        out.put("witnessXml", toXml(next, lastFuncs, lastSources));
        out.put("violated", evaluateViolated(next, lastConstraints));
        return out;
    }

    private Map<String, Object> diffExplain() throws Exception {
        if (lastSolution == null || !lastSolution.satisfiable()) throw new IllegalStateException("No active witness solution");
        return Map.of("violated", evaluateViolated(lastSolution, lastConstraints));
    }

    /** Evaluate labeled conjuncts at state 0; for `always phi` also list states where `phi` is false. */
    private List<Map<String, Object>> evaluateViolated(A4Solution sol, List<LabeledConstraint> constraints) {
        List<Map<String, Object>> violated = new ArrayList<>();
        int traceLen = sol.isTemporal() ? sol.getTraceLength() : 1;
        for (LabeledConstraint lc : constraints) {
            try {
                Object val = sol.eval(lc.expr, 0);
                if (Boolean.FALSE.equals(val)) {
                    Map<String, Object> entry = new LinkedHashMap<>();
                    entry.put("label", lc.label);
                    entry.put("side", lc.side);
                    entry.put("filename", lc.filename);
                    entry.put("line", lc.line);
                    // For `always phi`, inspect inner phi at each trace state (never invent "first failing state" for arbitrary temporal ops)
                    Expr stripped = lc.expr.deNOP();
                    if (sol.isTemporal() && stripped instanceof ExprUnary && ((ExprUnary) stripped).op == ExprUnary.Op.ALWAYS) {
                        Expr inner = ((ExprUnary) stripped).sub;
                        List<Integer> failingStates = new ArrayList<>();
                        for (int s = 0; s < traceLen; s++) {
                            try {
                                if (Boolean.FALSE.equals(sol.eval(inner, s))) failingStates.add(s);
                            } catch (Throwable ignored) { /* skip non-state-evaluable subexpr */ }
                        }
                        if (!failingStates.isEmpty()) entry.put("states", failingStates);
                    }
                    violated.add(entry);
                }
            } catch (Throwable ignored) {
                // Skip constraints whose symbols are not in scope for this evaluation
            }
        }
        return violated;
    }

    private static final class MergedProblem {
        final List<Sig> sigs;
        final List<Func> funcs;
        final Map<String, String> sources;
        final List<LabeledConstraint> baseConstraints;
        final List<LabeledConstraint> targetConstraints;
        final Expr baseFormula;
        final Expr targetFormula;
        final List<Decl> quantDecls;
        final int overall;
        final int bitwidth;
        final int maxseq;
        final int minprefix;
        final int maxprefix;
        final List<CommandScope> scopes;
        final String scopeDescription;
        final String stepsDescription;
        final Map<String, String> vocabularyOrigin;

        MergedProblem(
            List<Sig> sigs, List<Func> funcs, Map<String, String> sources,
            List<LabeledConstraint> baseConstraints, List<LabeledConstraint> targetConstraints,
            Expr baseFormula, Expr targetFormula, List<Decl> quantDecls,
            int overall, int bitwidth, int maxseq, int minprefix, int maxprefix,
            List<CommandScope> scopes, String scopeDescription, String stepsDescription,
            Map<String, String> vocabularyOrigin
        ) {
            this.sigs = sigs; this.funcs = funcs; this.sources = sources;
            this.baseConstraints = baseConstraints; this.targetConstraints = targetConstraints;
            this.baseFormula = baseFormula; this.targetFormula = targetFormula; this.quantDecls = quantDecls;
            this.overall = overall; this.bitwidth = bitwidth; this.maxseq = maxseq;
            this.minprefix = minprefix; this.maxprefix = maxprefix;
            this.scopes = scopes; this.scopeDescription = scopeDescription; this.stepsDescription = stepsDescription;
            this.vocabularyOrigin = vocabularyOrigin;
        }

        Command makeCommand(String label, Expr formula) {
            return new Command(
                Pos.UNKNOWN, null, label, false,
                overall, bitwidth, maxseq, minprefix, maxprefix, -1,
                scopes, Collections.emptyList(), null, formula, null
            );
        }
    }

    /** Tier B: target module is the carrier; base expressions are rebound to target Sigs and Fields. */
    private MergedProblem buildTierB(String level, String targetName, int defaultScope, int defaultSteps) throws Exception {
        Map<String, Sig> sigMap = new LinkedHashMap<>();
        Map<String, Sig.Field> fieldMap = new LinkedHashMap<>();
        Map<String, String> vocabOrigin = new LinkedHashMap<>();

        for (Sig s : targetMod.getAllReachableSigs()) {
            if (s.builtin) continue;
            sigMap.put(s.label, s);
            vocabOrigin.put(s.label, "shared");
            for (Sig.Field f : s.getFields()) {
                fieldMap.put(s.label + "." + f.label, f);
                vocabOrigin.put(s.label + "." + f.label, "shared");
            }
        }

        RebindVisitor rebindBase = new RebindVisitor(sigMap, fieldMap, "__base$");
        List<LabeledConstraint> baseC = new ArrayList<>();
        List<LabeledConstraint> targetC = new ArrayList<>();

        collectModuleFacts(baseMod, "base", rebindBase, baseC);
        collectModuleFacts(targetMod, "target", null, targetC);
        collectSigFacts(baseMod, "base", rebindBase, baseC);
        collectSigFacts(targetMod, "target", null, targetC);

        List<Decl> quantDecls = null;
        if ("command".equals(level)) {
            Command tc = findCommandByLabel(targetMod, targetName);
            Command bc = findCommandByLabel(baseMod, targetName);
            if (tc == null || bc == null) throw new IllegalArgumentException("Matched command not found: " + targetName);
            baseC.add(new LabeledConstraint("command " + bc.label, "base", bc.pos, rebindBase.visitThis(bc.formula)));
            targetC.add(new LabeledConstraint("command " + tc.label, "target", tc.pos, tc.formula));
        } else if ("predicate".equals(level)) {
            Func tf = findFuncByName(targetMod, targetName, true);
            Func bf = findFuncByName(baseMod, targetName, true);
            if (tf == null || bf == null) throw new IllegalArgumentException("Matched predicate not found: " + targetName);
            if (tf.count() != bf.count()) throw new IllegalArgumentException("Predicate arity differs: " + targetName);
            List<ExprVar> sharedParams = new ArrayList<>();
            quantDecls = new ArrayList<>();
            Map<ExprVar, Expr> bParamBind = new LinkedHashMap<>();
            Map<ExprVar, Expr> tParamBind = new LinkedHashMap<>();
            for (Decl d : tf.decls) {
                List<ExprHasName> freshNames = new ArrayList<>();
                for (ExprHasName n : d.names) {
                    ExprVar v = ExprVar.make(Pos.UNKNOWN, n.label, d.expr.type());
                    sharedParams.add(v);
                    freshNames.add(v);
                }
                quantDecls.add(new Decl(null, d.disjoint, d.disjoint2, null, freshNames, d.expr));
            }
            List<ExprVar> bParams = bf.params();
            List<ExprVar> tParams = tf.params();
            for (int i = 0; i < sharedParams.size(); i++) {
                bParamBind.put(bParams.get(i), sharedParams.get(i));
                tParamBind.put(tParams.get(i), sharedParams.get(i));
            }
            Expr bBody = rebindBase.rebindWithVars(bf.getBody(), bParamBind);
            Expr tBody = new RebindVisitor(sigMap, fieldMap, "__t$").rebindWithVars(tf.getBody(), tParamBind);
            baseC.add(new LabeledConstraint("pred " + targetName, "base", bf.pos, bBody));
            targetC.add(new LabeledConstraint("pred " + targetName, "target", tf.pos, tBody));
        } else if ("assertion".equals(level)) {
            // Assertions compared using declarations only (base facts not forced unless part of assertion)
            baseC.clear();
            targetC.clear();
            Assert ta = findAssertion(targetMod, targetName);
            Assert ba = findAssertion(baseMod, targetName);
            if (ta == null || ba == null) throw new IllegalArgumentException("Matched assertion not found: " + targetName);
            baseC.add(new LabeledConstraint("assert " + ba.label, "base", ba.pos, rebindBase.visitThis(ba.expr)));
            targetC.add(new LabeledConstraint("assert " + ta.label, "target", ta.pos, ta.expr));
        }

        Expr baseFormula = conjoin(baseC);
        Expr targetFormula = conjoin(targetC);

        boolean temporal = baseFormula.hasTemporal() || targetFormula.hasTemporal() || hasAnyVarSig(targetMod.getAllReachableSigs());
        int overall = defaultScope;
        int bitwidth = 4;
        int maxseq = -1;
        int minprefix = temporal ? 1 : -1;
        int maxprefix = temporal ? defaultSteps : -1;
        List<CommandScope> scopes = new ArrayList<>();
        if ("command".equals(level)) {
            Command tc = findCommandByLabel(targetMod, targetName);
            Command bc = findCommandByLabel(baseMod, targetName);
            if (tc != null && bc != null) {
                overall = Math.max(Math.max(1, tc.overall), Math.max(1, bc.overall));
                bitwidth = Math.max(tc.bitwidth, bc.bitwidth);
                if (tc.maxprefix > 0 || bc.maxprefix > 0) {
                    minprefix = Math.min(tc.minprefix > 0 ? tc.minprefix : 1, bc.minprefix > 0 ? bc.minprefix : 1);
                    maxprefix = Math.max(tc.maxprefix, bc.maxprefix);
                }
                scopes.addAll(mergeCommandScopes(bc, tc, sigMap, baseC, targetC));
                baseFormula = conjoin(baseC);
                targetFormula = conjoin(targetC);
            }
        }

        List<Func> funcs = new ArrayList<>();
        for (Func f : targetMod.getAllFunc()) funcs.add(f);
        funcs.addAll(rebindBase.clonedFuncs.values());

        Map<String, String> mergedSources = new LinkedHashMap<>();
        mergedSources.putAll(baseSources);
        mergedSources.putAll(targetSources);

        String stepsDesc = maxprefix > 0 ? minprefix + ".." + maxprefix + " steps" : "static";
        String scopeDesc = "for " + overall + (maxprefix > 0 ? " but " + stepsDesc : "");
        return new MergedProblem(
            new ArrayList<>(targetMod.getAllReachableSigs()), funcs, mergedSources,
            baseC, targetC, baseFormula, targetFormula, quantDecls,
            overall, bitwidth, maxseq, minprefix, maxprefix, scopes, scopeDesc, stepsDesc, vocabOrigin
        );
    }

    /** Tier C: clean-room Alloy 6 vocabulary merge (flattened prim sigs + per-version hierarchy/multiplicity/closed-world/var constraints). */
    private MergedProblem buildTierC(String level, String targetName, String vocabulary, int defaultScope, int defaultSteps) throws Exception {
        Map<String, Sig> baseSigsByLabel = new LinkedHashMap<>();
        Map<String, Sig> targetSigsByLabel = new LinkedHashMap<>();
        for (Sig s : baseMod.getAllReachableSigs()) if (!s.builtin) baseSigsByLabel.put(s.label, s);
        for (Sig s : targetMod.getAllReachableSigs()) if (!s.builtin) targetSigsByLabel.put(s.label, s);

        Set<String> allSigLabels = new LinkedHashSet<>();
        allSigLabels.addAll(baseSigsByLabel.keySet());
        allSigLabels.addAll(targetSigsByLabel.keySet());

        // Check util/ordering compatibility: if both order the same signature, keep ordering sigs cleanly
        Map<String, Sig> mergedSigMap = new LinkedHashMap<>();
        Map<String, String> vocabOrigin = new LinkedHashMap<>();
        List<Sig> mergedSigList = new ArrayList<>();
        boolean anyTemporal = false;

        for (String label : allSigLabels) {
            Sig bs = baseSigsByLabel.get(label);
            Sig ts = targetSigsByLabel.get(label);
            boolean isVar = (bs != null && bs.isVariable != null) || (ts != null && ts.isVariable != null);
            if (isVar) anyTemporal = true;

            // Create flat top-level PrimSig (no extends, no multiplicity, no abstract -> enforced per-version!)
            Sig.PrimSig merged = isVar
                ? new Sig.PrimSig(label, Attr.VARIABLE)
                : new Sig.PrimSig(label);
            mergedSigMap.put(label, merged);
            mergedSigList.add(merged);
            vocabOrigin.put(label, bs != null && ts != null ? "shared" : (ts != null ? "target-only" : "base-only"));
        }

        // Collect union of fields per signature label and create merged fields
        Map<String, Sig.Field> mergedFieldMap = new LinkedHashMap<>();
        // Track per-version field declarations for typing/multiplicity constraints
        Map<String, Sig.Field> baseFieldsByKey = new LinkedHashMap<>();
        Map<String, Sig.Field> targetFieldsByKey = new LinkedHashMap<>();
        for (Sig bs : baseSigsByLabel.values()) for (Sig.Field f : bs.getFields()) baseFieldsByKey.put(bs.label + "." + f.label, f);
        for (Sig ts : targetSigsByLabel.values()) for (Sig.Field f : ts.getFields()) targetFieldsByKey.put(ts.label + "." + f.label, f);

        Set<String> allFieldKeys = new LinkedHashSet<>();
        allFieldKeys.addAll(baseFieldsByKey.keySet());
        allFieldKeys.addAll(targetFieldsByKey.keySet());

        RebindVisitor sigOnlyRebind = new RebindVisitor(mergedSigMap, Collections.emptyMap(), "__sig$");

        for (String fk : allFieldKeys) {
            Sig.Field bf = baseFieldsByKey.get(fk);
            Sig.Field tf = targetFieldsByKey.get(fk);
            String ownerLabel = bf != null ? bf.sig.label : tf.sig.label;
            String fieldName = bf != null ? bf.label : tf.label;
            Sig ownerMerged = mergedSigMap.get(ownerLabel);
            boolean isVar = (bf != null && bf.isVariable != null) || (tf != null && tf.isVariable != null);
            if (isVar) anyTemporal = true;

            // Compute union of rebound field target bounds (stripping multiplicities -> plain `set` bound)
            Expr bBound = bf != null ? stripMultiplicity(sigOnlyRebind.visitThis(bf.decl().expr)) : null;
            Expr tBound = tf != null ? stripMultiplicity(sigOnlyRebind.visitThis(tf.decl().expr)) : null;
            Expr mergedBound;
            if (bBound != null && tBound != null) {
                if (bBound.type().arity() != tBound.type().arity()) {
                    throw new IllegalArgumentException("Unsupported: field " + fk + " changed arity across versions");
                }
                mergedBound = bBound.plus(tBound);
            } else {
                mergedBound = bBound != null ? bBound : tBound;
            }
            Sig.Field mergedField;
            if (isVar) {
                Sig.Field[] created = ownerMerged.addTrickyField(
                    Pos.UNKNOWN, null, null, null, null, Pos.UNKNOWN,
                    Collections.singletonList(ExprVar.make(Pos.UNKNOWN, fieldName, mergedBound.type())),
                    mergedBound.setOf()
                );
                mergedField = created[0];
            } else {
                mergedField = ownerMerged.addField(fieldName, mergedBound.setOf());
            }
            mergedFieldMap.put(fk, mergedField);
            vocabOrigin.put(fk, bf != null && tf != null ? "shared" : (tf != null ? "target-only" : "base-only"));
        }

        RebindVisitor rebindBase = new RebindVisitor(mergedSigMap, mergedFieldMap, "__base$");
        RebindVisitor rebindTarget = new RebindVisitor(mergedSigMap, mergedFieldMap, "__target$");

        List<LabeledConstraint> baseC = new ArrayList<>();
        List<LabeledConstraint> targetC = new ArrayList<>();

        // 1. Per-version signature & hierarchy & multiplicity & static-var & closed-world constraints
        encodeVersionVocabularyConstraints("base", baseSigsByLabel, baseFieldsByKey, mergedSigMap, mergedFieldMap, rebindBase, "closed".equals(vocabulary), anyTemporal, baseC);
        encodeVersionVocabularyConstraints("target", targetSigsByLabel, targetFieldsByKey, mergedSigMap, mergedFieldMap, rebindTarget, "closed".equals(vocabulary), anyTemporal, targetC);

        // 2. Module facts and signature facts
        collectModuleFacts(baseMod, "base", rebindBase, baseC);
        collectModuleFacts(targetMod, "target", rebindTarget, targetC);
        collectSigFacts(baseMod, "base", rebindBase, baseC);
        collectSigFacts(targetMod, "target", rebindTarget, targetC);

        // 3. Level-specific formulas
        if ("command".equals(level)) {
            Command tc = findCommandByLabel(targetMod, targetName);
            Command bc = findCommandByLabel(baseMod, targetName);
            if (tc == null || bc == null) throw new IllegalArgumentException("Matched command not found: " + targetName);
            baseC.add(new LabeledConstraint("command " + bc.label, "base", bc.pos, rebindBase.visitThis(bc.formula)));
            targetC.add(new LabeledConstraint("command " + tc.label, "target", tc.pos, rebindTarget.visitThis(tc.formula)));
        } else if ("assertion".equals(level)) {
            Assert ta = findAssertion(targetMod, targetName);
            Assert ba = findAssertion(baseMod, targetName);
            if (ta == null || ba == null) throw new IllegalArgumentException("Matched assertion not found: " + targetName);
            baseC.add(new LabeledConstraint("assert " + ba.label, "base", ba.pos, rebindBase.visitThis(ba.expr)));
            targetC.add(new LabeledConstraint("assert " + ta.label, "target", ta.pos, rebindTarget.visitThis(ta.expr)));
        }

        Expr baseFormula = conjoin(baseC);
        Expr targetFormula = conjoin(targetC);
        if (baseFormula.hasTemporal() || targetFormula.hasTemporal()) anyTemporal = true;

        int overall = defaultScope;
        int bitwidth = 4;
        int maxseq = -1;
        int minprefix = anyTemporal ? 1 : -1;
        int maxprefix = anyTemporal ? defaultSteps : -1;
        List<CommandScope> scopes = new ArrayList<>();
        if ("command".equals(level)) {
            Command tc = findCommandByLabel(targetMod, targetName);
            Command bc = findCommandByLabel(baseMod, targetName);
            if (tc != null && bc != null) {
                overall = Math.max(Math.max(1, tc.overall), Math.max(1, bc.overall));
                bitwidth = Math.max(tc.bitwidth, bc.bitwidth);
                if (tc.maxprefix > 0 || bc.maxprefix > 0) {
                    minprefix = Math.min(tc.minprefix > 0 ? tc.minprefix : 1, bc.minprefix > 0 ? bc.minprefix : 1);
                    maxprefix = Math.max(tc.maxprefix, bc.maxprefix);
                }
                scopes.addAll(mergeCommandScopes(bc, tc, mergedSigMap, baseC, targetC));
                baseFormula = conjoin(baseC);
                targetFormula = conjoin(targetC);
            }
        }

        List<Func> funcs = new ArrayList<>();
        funcs.addAll(rebindBase.clonedFuncs.values());
        funcs.addAll(rebindTarget.clonedFuncs.values());
        Map<String, String> mergedSources = new LinkedHashMap<>();
        mergedSources.putAll(baseSources);
        mergedSources.putAll(targetSources);

        String stepsDesc = maxprefix > 0 ? minprefix + ".." + maxprefix + " steps" : "static";
        String scopeDesc = "for " + overall + (maxprefix > 0 ? " but " + stepsDesc : "");
        return new MergedProblem(
            mergedSigList, funcs, mergedSources,
            baseC, targetC, baseFormula, targetFormula, null,
            overall, bitwidth, maxseq, minprefix, maxprefix, scopes, scopeDesc, stepsDesc, vocabOrigin
        );
    }

    private void encodeVersionVocabularyConstraints(
        String side,
        Map<String, Sig> versionSigs,
        Map<String, Sig.Field> versionFields,
        Map<String, Sig> mergedSigs,
        Map<String, Sig.Field> mergedFields,
        RebindVisitor rebind,
        boolean closedWorld,
        boolean anyTemporal,
        List<LabeledConstraint> out
    ) throws Exception {
        // Track children per parent for `abstract` and sibling disjointness
        Map<String, List<Sig>> primChildren = new LinkedHashMap<>();

        for (Map.Entry<String, Sig> entry : mergedSigs.entrySet()) {
            String label = entry.getKey();
            Sig merged = entry.getValue();
            Sig vs = versionSigs.get(label);

            if (vs == null) {
                if (closedWorld) {
                    Expr empty = merged.no();
                    if (merged.isVariable != null || anyTemporal) empty = empty.always();
                    out.add(new LabeledConstraint("closed-world no " + cleanLabel(label), side, Pos.UNKNOWN, empty));
                }
                continue;
            }

            // If merged sig is var, but static in this version -> always (S' = S)
            if (merged.isVariable != null && vs.isVariable == null) {
                out.add(new LabeledConstraint("static " + cleanLabel(label), side, vs.pos, merged.prime().equal(merged).always()));
            }

            // Multiplicity constraints
            Expr mult = null;
            if (vs.isOne != null) mult = merged.one();
            else if (vs.isLone != null) mult = merged.lone();
            else if (vs.isSome != null) mult = merged.some();
            if (mult != null) {
                if (merged.isVariable != null) mult = mult.always();
                out.add(new LabeledConstraint("multiplicity " + cleanLabel(label), side, vs.pos, mult));
            }

            // Hierarchy constraints
            if (vs instanceof Sig.PrimSig) {
                Sig.PrimSig ps = (Sig.PrimSig) vs;
                if (ps.parent != null && !ps.parent.builtin && mergedSigs.containsKey(ps.parent.label)) {
                    Sig mergedParent = mergedSigs.get(ps.parent.label);
                    Expr sub = merged.in(mergedParent);
                    if (merged.isVariable != null || mergedParent.isVariable != null) sub = sub.always();
                    out.add(new LabeledConstraint(cleanLabel(label) + " extends " + cleanLabel(ps.parent.label), side, vs.pos, sub));
                    primChildren.computeIfAbsent(ps.parent.label, k -> new ArrayList<>()).add(merged);
                }
            } else if (vs instanceof Sig.SubsetSig) {
                Sig.SubsetSig ss = (Sig.SubsetSig) vs;
                Expr union = null;
                for (Sig p : ss.parents) {
                    Sig mp = p.builtin ? p : mergedSigs.get(p.label);
                    if (mp != null) union = union == null ? mp : union.plus(mp);
                }
                if (union != null) {
                    Expr sub = merged.in(union);
                    if (merged.isVariable != null) sub = sub.always();
                    out.add(new LabeledConstraint(cleanLabel(label) + " in parent", side, vs.pos, sub));
                }
            }
        }

        // Disjointness of sibling `extends` signatures & `abstract` coverage
        for (Map.Entry<String, List<Sig>> pe : primChildren.entrySet()) {
            String parentLabel = pe.getKey();
            List<Sig> kids = pe.getValue();
            Sig vsParent = versionSigs.get(parentLabel);
            Sig mergedParent = mergedSigs.get(parentLabel);
            for (int i = 0; i < kids.size(); i++) {
                for (int j = i + 1; j < kids.size(); j++) {
                    Expr disj = kids.get(i).intersect(kids.get(j)).no();
                    if (kids.get(i).isVariable != null || kids.get(j).isVariable != null) disj = disj.always();
                    out.add(new LabeledConstraint("disjoint " + cleanLabel(kids.get(i).label) + ", " + cleanLabel(kids.get(j).label), side, Pos.UNKNOWN, disj));
                }
            }
            if (vsParent != null && vsParent.isAbstract != null && mergedParent != null) {
                Expr union = null;
                for (Sig k : kids) union = union == null ? k : union.plus(k);
                Expr absConstraint = union == null ? mergedParent.no() : mergedParent.in(union);
                if (mergedParent.isVariable != null || anyTemporal) absConstraint = absConstraint.always();
                out.add(new LabeledConstraint("abstract " + cleanLabel(parentLabel), side, vsParent.pos, absConstraint));
            }
        }

        // Top-level prim sigs in the same version are pairwise disjoint
        List<Sig> topLevel = new ArrayList<>();
        for (Map.Entry<String, Sig> entry : versionSigs.entrySet()) {
            Sig vs = entry.getValue();
            if (vs instanceof Sig.PrimSig && (((Sig.PrimSig) vs).parent == null || ((Sig.PrimSig) vs).parent.builtin)) {
                topLevel.add(mergedSigs.get(entry.getKey()));
            }
        }
        for (int i = 0; i < topLevel.size(); i++) {
            for (int j = i + 1; j < topLevel.size(); j++) {
                Expr disj = topLevel.get(i).intersect(topLevel.get(j)).no();
                if (topLevel.get(i).isVariable != null || topLevel.get(j).isVariable != null) disj = disj.always();
                out.add(new LabeledConstraint("disjoint top-level " + cleanLabel(topLevel.get(i).label) + ", " + cleanLabel(topLevel.get(j).label), side, Pos.UNKNOWN, disj));
            }
        }

        // Field constraints: domain/range, multiplicity, static-var, closed-world
        for (Map.Entry<String, Sig.Field> fe : mergedFields.entrySet()) {
            String fk = fe.getKey();
            Sig.Field mergedField = fe.getValue();
            Sig.Field vf = versionFields.get(fk);
            if (vf == null) {
                if (closedWorld) {
                    Expr empty = mergedField.no();
                    if (mergedField.isVariable != null || anyTemporal) empty = empty.always();
                    out.add(new LabeledConstraint("closed-world no " + fk, side, Pos.UNKNOWN, empty));
                }
                continue;
            }
            if (mergedField.isVariable != null && vf.isVariable == null) {
                out.add(new LabeledConstraint("static field " + fk, side, vf.pos, mergedField.prime().equal(mergedField).always()));
            }
            Sig ownerMerged = mergedSigs.get(vf.sig.label);
            Expr reboundDecl = rebind.visitThis(vf.decl().expr);
            ExprVar x = ExprVar.make(Pos.UNKNOWN, "this_f", ownerMerged.type());
            Decl d = new Decl(null, null, null, null, Collections.singletonList(x), ownerMerged.oneOf());
            Expr typing = ExprQt.Op.ALL.make(Pos.UNKNOWN, Pos.UNKNOWN, Collections.singletonList(d), x.join(mergedField).in(reboundDecl));
            // Also ensure domain is subset of ownerMerged (important when ownerMerged is var or absent)
            if (mergedField.isVariable != null || ownerMerged.isVariable != null) typing = typing.always();
            out.add(new LabeledConstraint("field type " + fk, side, vf.pos, typing));
        }
    }

    private List<CommandScope> mergeCommandScopes(
        Command bc, Command tc, Map<String, Sig> sigMap,
        List<LabeledConstraint> baseC, List<LabeledConstraint> targetC
    ) throws Exception {
        Map<String, CommandScope> bScopes = new LinkedHashMap<>();
        Map<String, CommandScope> tScopes = new LinkedHashMap<>();
        for (CommandScope cs : bc.scope) bScopes.put(cs.sig.label, cs);
        for (CommandScope cs : tc.scope) tScopes.put(cs.sig.label, cs);

        Set<String> all = new LinkedHashSet<>();
        all.addAll(bScopes.keySet());
        all.addAll(tScopes.keySet());

        List<CommandScope> merged = new ArrayList<>();
        for (String label : all) {
            Sig s = sigMap.get(label);
            if (s == null) continue;
            CommandScope bs = bScopes.get(label);
            CommandScope ts = tScopes.get(label);
            int bEnd = bs != null ? bs.endingScope : Math.max(1, bc.overall);
            int tEnd = ts != null ? ts.endingScope : Math.max(1, tc.overall);
            boolean bExact = bs != null && bs.isExact;
            boolean tExact = ts != null && ts.isExact;
            boolean bothExact = bExact && tExact && bEnd == tEnd;
            merged.add(new CommandScope(s, bothExact, Math.max(bEnd, tEnd)));
            // One-sided exact scope becomes a cardinality constraint in that version's formula (as in alloy-diff)
            if (bExact && !bothExact) {
                baseC.add(new LabeledConstraint("exact scope " + cleanLabel(label) + " = " + bEnd, "base", bc.pos, s.cardinality().equal(ExprConstant.makeNUMBER(bEnd))));
            }
            if (tExact && !bothExact) {
                targetC.add(new LabeledConstraint("exact scope " + cleanLabel(label) + " = " + tEnd, "target", tc.pos, s.cardinality().equal(ExprConstant.makeNUMBER(tEnd))));
            }
        }
        return merged;
    }

    private static Expr stripMultiplicity(Expr expr) {
        Expr cur = expr.deNOP();
        if (cur instanceof ExprUnary) {
            ExprUnary u = (ExprUnary) cur;
            if (u.op == ExprUnary.Op.ONEOF || u.op == ExprUnary.Op.LONEOF || u.op == ExprUnary.Op.SOMEOF || u.op == ExprUnary.Op.SETOF || u.op == ExprUnary.Op.EXACTLYOF) {
                return stripMultiplicity(u.sub);
            }
        }
        if (cur instanceof ExprBinary) {
            ExprBinary b = (ExprBinary) cur;
            switch (b.op) {
                case ARROW: case ANY_ARROW_SOME: case ANY_ARROW_ONE: case ANY_ARROW_LONE:
                case SOME_ARROW_ANY: case SOME_ARROW_SOME: case SOME_ARROW_ONE: case SOME_ARROW_LONE:
                case ONE_ARROW_ANY: case ONE_ARROW_SOME: case ONE_ARROW_ONE: case ONE_ARROW_LONE:
                case LONE_ARROW_ANY: case LONE_ARROW_SOME: case LONE_ARROW_ONE: case LONE_ARROW_LONE:
                case ISSEQ_ARROW_LONE:
                    return stripMultiplicity(b.left).product(stripMultiplicity(b.right));
                default: break;
            }
        }
        return cur;
    }

    private static void collectModuleFacts(CompModule mod, String side, RebindVisitor rebind, List<LabeledConstraint> out) throws Exception {
        for (CompModule reachable : mod.getAllReachableModules()) {
            for (Pair<String, Expr> f : reachable.getAllFacts()) {
                Expr body = rebind != null ? rebind.visitThis(f.b) : f.b;
                String name = f.a != null && !f.a.isBlank() ? f.a : "fact";
                out.add(new LabeledConstraint(name, side, f.b.pos, body));
            }
        }
    }

    private static void collectSigFacts(CompModule mod, String side, RebindVisitor rebind, List<LabeledConstraint> out) throws Exception {
        for (Sig s : mod.getAllReachableSigs()) {
            if (s.builtin) continue;
            for (Expr sf : s.getFacts()) {
                // Sig facts implicitly quantify `all this: S | sf`
                Expr quantified;
                if (rebind != null) {
                    Expr targetSig = rebind.visitThis(s);
                    ExprVar thisVar = ExprVar.make(Pos.UNKNOWN, "this", targetSig.type());
                    Map<ExprVar, Expr> bind = new LinkedHashMap<>();
                    bind.put((ExprVar) s.decl.get(), thisVar);
                    Expr body = rebind.rebindWithVars(sf, bind);
                    Decl d = new Decl(null, null, null, null, Collections.singletonList(thisVar), targetSig.oneOf());
                    quantified = ExprQt.Op.ALL.make(Pos.UNKNOWN, Pos.UNKNOWN, Collections.singletonList(d), body);
                } else {
                    quantified = ExprQt.Op.ALL.make(Pos.UNKNOWN, Pos.UNKNOWN, Collections.singletonList(s.decl), sf);
                }
                if (s.isVariable != null) quantified = quantified.always();
                out.add(new LabeledConstraint("sig fact " + cleanLabel(s.label), side, sf.pos, quantified));
            }
        }
    }

    private static Expr conjoin(List<LabeledConstraint> constraints) {
        if (constraints.isEmpty()) return ExprConstant.TRUE;
        Expr acc = constraints.get(0).expr;
        for (int i = 1; i < constraints.size(); i++) acc = acc.and(constraints.get(i).expr);
        return acc;
    }

    private static boolean hasAnyVarSig(Iterable<Sig> sigs) {
        for (Sig s : sigs) {
            if (s.isVariable != null) return true;
            for (Sig.Field f : s.getFields()) if (f.isVariable != null) return true;
        }
        return false;
    }

    /** Check whether base and target share identical non-builtin signature & field declarations (Tier B precondition). */
    private static boolean isSharedVocabulary(CompModule a, CompModule b) {
        Map<String, Sig> mapA = new LinkedHashMap<>();
        Map<String, Sig> mapB = new LinkedHashMap<>();
        for (Sig s : a.getAllReachableSigs()) if (!s.builtin) mapA.put(s.label, s);
        for (Sig s : b.getAllReachableSigs()) if (!s.builtin) mapB.put(s.label, s);
        if (!mapA.keySet().equals(mapB.keySet())) return false;
        for (String label : mapA.keySet()) {
            Sig sa = mapA.get(label);
            Sig sb = mapB.get(label);
            if ((sa.isAbstract != null) != (sb.isAbstract != null)) return false;
            if ((sa.isOne != null) != (sb.isOne != null)) return false;
            if ((sa.isLone != null) != (sb.isLone != null)) return false;
            if ((sa.isSome != null) != (sb.isSome != null)) return false;
            if ((sa.isVariable != null) != (sb.isVariable != null)) return false;
            if (sa.getClass() != sb.getClass()) return false;
            if (sa instanceof Sig.PrimSig) {
                Sig pa = ((Sig.PrimSig) sa).parent;
                Sig pb = ((Sig.PrimSig) sb).parent;
                String pal = pa != null ? pa.label : "";
                String pbl = pb != null ? pb.label : "";
                if (!pal.equals(pbl)) return false;
            } else if (sa instanceof Sig.SubsetSig) {
                List<String> pa = new ArrayList<>();
                List<String> pb = new ArrayList<>();
                for (Sig p : ((Sig.SubsetSig) sa).parents) pa.add(p.label);
                for (Sig p : ((Sig.SubsetSig) sb).parents) pb.add(p.label);
                if (!pa.equals(pb)) return false;
            }
            Map<String, Sig.Field> fa = new LinkedHashMap<>();
            Map<String, Sig.Field> fb = new LinkedHashMap<>();
            for (Sig.Field f : sa.getFields()) fa.put(f.label, f);
            for (Sig.Field f : sb.getFields()) fb.put(f.label, f);
            if (!fa.keySet().equals(fb.keySet())) return false;
            for (String fn : fa.keySet()) {
                Sig.Field f1 = fa.get(fn);
                Sig.Field f2 = fb.get(fn);
                if ((f1.isVariable != null) != (f2.isVariable != null)) return false;
                if (!f1.decl().expr.toString().equals(f2.decl().expr.toString())) return false;
            }
        }
        return true;
    }

    /** AST visitor that rebinds all Sig, Field, ExprVar, and Func references into the carrier/merged vocabulary. */
    private static final class RebindVisitor extends VisitReturn<Expr> {
        private final Map<String, Sig> sigs;
        private final Map<String, Sig.Field> fields;
        private final String funcPrefix;
        private final Map<ExprVar, Expr> vars = new LinkedHashMap<>();
        final Map<Func, Func> clonedFuncs = new LinkedHashMap<>();

        RebindVisitor(Map<String, Sig> sigs, Map<String, Sig.Field> fields, String funcPrefix) {
            this.sigs = sigs;
            this.fields = fields;
            this.funcPrefix = funcPrefix;
        }

        Expr rebindWithVars(Expr expr, Map<ExprVar, Expr> bindings) throws Err {
            Map<ExprVar, Expr> saved = new LinkedHashMap<>(vars);
            vars.putAll(bindings);
            try { return visitThis(expr); }
            finally { vars.clear(); vars.putAll(saved); }
        }

        @Override public Expr visit(Sig x) throws Err {
            if (x.builtin) return x;
            Sig mapped = sigs.get(x.label);
            return mapped != null ? mapped : Sig.NONE;
        }

        @Override public Expr visit(Sig.Field x) throws Err {
            Sig.Field mapped = fields.get(x.sig.label + "." + x.label);
            if (mapped == null) throw new IllegalStateException("Unmapped field: " + x.sig.label + "." + x.label);
            return mapped;
        }

        @Override public Expr visit(ExprVar x) throws Err {
            Expr mapped = vars.get(x);
            if (mapped != null) return mapped;
            // Match by name if bound in outer scope
            for (Map.Entry<ExprVar, Expr> e : vars.entrySet()) {
                if (e.getKey().label.equals(x.label)) return e.getValue();
            }
            return x;
        }

        @Override public Expr visit(ExprConstant x) throws Err { return x; }

        @Override public Expr visit(ExprUnary x) throws Err {
            Expr sub = visitThis(x.sub);
            if (x.op == ExprUnary.Op.NOOP) return sub;
            return x.op.make(x.pos, sub);
        }

        @Override public Expr visit(ExprBinary x) throws Err {
            return x.op.make(x.pos, x.closingBracket, visitThis(x.left), visitThis(x.right));
        }

        @Override public Expr visit(ExprList x) throws Err {
            List<Expr> args = new ArrayList<>(x.args.size());
            for (Expr a : x.args) args.add(visitThis(a));
            return ExprList.make(x.pos, x.closingBracket, x.op, args);
        }

        @Override public Expr visit(ExprITE x) throws Err {
            return ExprITE.make(x.pos, visitThis(x.cond), visitThis(x.left), visitThis(x.right));
        }

        @Override public Expr visit(ExprLet x) throws Err {
            Expr bound = visitThis(x.expr);
            ExprVar fresh = ExprVar.make(x.var.pos, x.var.label, bound.type());
            Expr prev = vars.put(x.var, fresh);
            try { return ExprLet.make(x.pos, fresh, bound, visitThis(x.sub)); }
            finally { if (prev == null) vars.remove(x.var); else vars.put(x.var, prev); }
        }

        @Override public Expr visit(ExprQt x) throws Err {
            List<Decl> newDecls = new ArrayList<>(x.decls.size());
            Map<ExprVar, Expr> prev = new LinkedHashMap<>();
            List<ExprVar> added = new ArrayList<>();
            try {
                for (Decl d : x.decls) {
                    Expr bound = visitThis(d.expr);
                    List<ExprHasName> newNames = new ArrayList<>(d.names.size());
                    for (ExprHasName n : d.names) {
                        ExprVar ev = (ExprVar) n;
                        ExprVar fresh = ExprVar.make(ev.pos, ev.label, bound.type());
                        newNames.add(fresh);
                        if (vars.containsKey(ev)) prev.put(ev, vars.get(ev));
                        else added.add(ev);
                        vars.put(ev, fresh);
                    }
                    newDecls.add(new Decl(d.isPrivate, d.disjoint, d.disjoint2, d.isVar, newNames, bound));
                }
                return x.op.make(x.pos, x.closingBracket, newDecls, visitThis(x.sub));
            } finally {
                for (ExprVar k : added) vars.remove(k);
                vars.putAll(prev);
            }
        }

        @Override public Expr visit(ExprCall x) throws Err {
            Func targetFun = cloneFunc(x.fun);
            List<Expr> args = new ArrayList<>(x.args.size());
            for (Expr a : x.args) args.add(visitThis(a));
            return ExprCall.make(x.pos, x.closingBracket, targetFun, args, x.extraWeight);
        }

        private Func cloneFunc(Func orig) throws Err {
            Func cached = clonedFuncs.get(orig);
            if (cached != null) return cached;
            List<Decl> newDecls = new ArrayList<>(orig.decls.size());
            Map<ExprVar, Expr> paramMap = new LinkedHashMap<>();
            for (Decl d : orig.decls) {
                Expr bound = visitThis(d.expr);
                List<ExprHasName> names = new ArrayList<>(d.names.size());
                for (ExprHasName n : d.names) {
                    ExprVar ev = (ExprVar) n;
                    ExprVar fresh = ExprVar.make(ev.pos, ev.label, bound.type());
                    names.add(fresh);
                    paramMap.put(ev, fresh);
                }
                newDecls.add(new Decl(d.isPrivate, d.disjoint, d.disjoint2, d.isVar, names, bound));
            }
            Expr ret = orig.isPred ? null : visitThis(orig.returnDecl);
            Func cloned = new Func(orig.pos, orig.isPrivate, funcPrefix + orig.label, newDecls, ret, ExprConstant.TRUE);
            clonedFuncs.put(orig, cloned);
            Expr newBody = rebindWithVars(orig.getBody(), paramMap);
            cloned.setBody(newBody);
            return cloned;
        }

        @Override public Expr visit(Func x) throws Err { return cloneFunc(x); }
        @Override public Expr visit(Assert x) throws Err { return visitThis(x.expr); }
        @Override public Expr visit(Macro x) throws Err { return x; }
    }

    private static int findMatchingCommand(Command tc, List<Command> baseCmds, Set<Integer> matched) {
        for (int i = 0; i < baseCmds.size(); i++) {
            if (!matched.contains(i) && baseCmds.get(i).label.equals(tc.label) && baseCmds.get(i).check == tc.check) return i;
        }
        for (int i = 0; i < baseCmds.size(); i++) {
            if (!matched.contains(i) && baseCmds.get(i).check == tc.check && baseCmds.get(i).toString().equals(tc.toString())) return i;
        }
        return -1;
    }

    private static Command findCommandByLabel(CompModule mod, String label) {
        for (Command c : mod.getAllCommands()) if (c.label.equals(label)) return c;
        return mod.getAllCommands().isEmpty() ? null : mod.getAllCommands().get(0);
    }

    private static Func findFuncByName(CompModule mod, String name, boolean isPred) {
        for (Func f : mod.getAllFunc()) {
            if (f.isPred == isPred && (f.label.equals(name) || cleanLabel(f.label).equals(name))) return f;
        }
        return null;
    }

    private static Assert findAssertion(CompModule mod, String name) {
        for (Assert a : mod.getAllAssertions()) if (a.label.equals(name)) return a;
        return null;
    }

    private static String cleanLabel(String label) {
        int slash = label.lastIndexOf('/');
        return slash >= 0 ? label.substring(slash + 1) : label;
    }

    private static String outcomeLabel(A4Solution sol, boolean check) {
        return sol.satisfiable() ? (check ? "counterexample" : "example") : (check ? "no-counterexample" : "no-instance");
    }

    private static String scopeString(Command c) {
        String s = c.toString();
        int idx = s.indexOf(" for ");
        return idx >= 0 ? s.substring(idx + 1) : "default";
    }

    private static String toXml(A4Solution sol, Iterable<Func> funcs, Map<String, String> sources) throws Exception {
        StringWriter xml = new StringWriter();
        sol.writeXML(new PrintWriter(xml), funcs, sources);
        return xml.toString();
    }

    private static Map<String, Object> location(String label, Pos pos) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("label", label);
        m.put("filename", pos != null ? pos.filename : "");
        m.put("line", pos != null ? pos.y : 0);
        m.put("column", pos != null ? pos.x : 0);
        return m;
    }

    private void requireLoaded() {
        if (baseMod == null || targetMod == null) throw new IllegalStateException("Call diff.load before running semantic diff");
    }
}
