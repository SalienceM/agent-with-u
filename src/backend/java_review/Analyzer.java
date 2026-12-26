import java.io.*;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.security.MessageDigest;
import java.util.*;
import java.util.stream.Collectors;
import javax.lang.model.element.*;
import javax.lang.model.util.Types;
import javax.tools.*;
import com.sun.source.tree.*;
import com.sun.source.util.*;

/** JDK 17 源码启动器。文件名仅作内存中的 URI，不拼接到本机路径。 */
public final class Analyzer {
    private static final class Source extends SimpleJavaFileObject {
        final String file, text;
        Source(String name, String text) throws Exception {
            super(new URI("mem", null, "/" + name, null), Kind.SOURCE);
            file = name;
            this.text = text;
        }
        public CharSequence getCharContent(boolean ignore) { return text; }
    }

    private static String part(DataInputStream stream) throws IOException {
        int length = stream.readInt();
        byte[] data = stream.readNBytes(length);
        if (data.length != length) throw new EOFException();
        return new String(data, StandardCharsets.UTF_8);
    }

    // 按记录输出，字段统一编码。源码中的换行、引号、分隔符都没有协议语义。
    private static long bytes;
    private static void emit(String type, Object... values) {
        StringBuilder line = new StringBuilder(type);
        for (Object v : values) {
            line.append('\t').append(Base64.getEncoder().encodeToString(
                String.valueOf(v).getBytes(StandardCharsets.UTF_8)));
        }
        bytes += line.length() + 2;
        if (bytes > 128L * 1024 * 1024) throw new IllegalStateException("Output limit");
        System.out.println(line);
    }

    private static String digest(String text) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(text.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception e) { throw new IllegalStateException(e); }
    }

    private static String file(JavaFileObject f) {
        return f == null ? "" : f.toUri().getPath().substring(1);
    }

    public static void main(String[] argv) throws Exception {
        emit("TOOL", System.getProperty("java.version"));
        List<Source> sources = new ArrayList<>();
        try (var in = new DataInputStream(new BufferedInputStream(Files.newInputStream(Path.of("sources.bin"))))) {
            int count = in.readInt();
            for (int i=0; i<count; i++) sources.add(new Source(part(in), part(in)));
        }
        var compiler = Objects.requireNonNull(ToolProvider.getSystemJavaCompiler());
        if (sources.isEmpty()) {
            emit("END", 0);
            return;
        }
        int[] errors = {0};
        Set<String> incomplete = new TreeSet<>();
        Map<String, NavigableSet<Long>> errorPositions = new HashMap<>();
        DiagnosticListener<JavaFileObject> listener = diagnostic -> {
            if (diagnostic.getKind() != Diagnostic.Kind.ERROR) return;
            String path = file(diagnostic.getSource());
            incomplete.add(path);
            errorPositions.computeIfAbsent(path, key -> new TreeSet<>()).add(diagnostic.getPosition());
            if (++errors[0] <= 150) emit("ERROR", path,
                diagnostic.getLineNumber(), diagnostic.getCode());
        };
        try (var fm = compiler.getStandardFileManager(listener, Locale.ROOT, StandardCharsets.UTF_8)) {
            // 仅允许显式源清单和 JDK 标准库。不生成字节码，不扫描当前目录的处理器。
            fm.setLocationFromPaths(StandardLocation.CLASS_PATH, List.of());
            fm.setLocationFromPaths(StandardLocation.SOURCE_PATH, List.of());
            var task = (JavacTask)compiler.getTask(null, fm, listener,
                List.of("--release","17","-proc:none","-implicit:none","-Xmaxerrs","100000"), null, sources);
            List<CompilationUnitTree> units = new ArrayList<>();
            task.parse().forEach(units::add);
            task.analyze();
            for (var unit : units) {
                var positions = errorPositions.getOrDefault(file(unit.getSourceFile()), Collections.emptyNavigableSet());
                new Scan(task, unit, positions).scan(unit, null);
            }
        }
        for (String path : incomplete) emit("INCOMPLETE",path);
        emit("END", errors[0]);
    }

    private static String shortText(Object value) {
        String s = String.valueOf(value);
        return s.length() <= 180 ? s : s.substring(0, 179) + "…";
    }

    // 未接线的出口只在本方法中流转。保留两个分支的独立出口，避免把提前返回接到下一条语句。
    private record Port(int source, String label) {}
    private static final class Flow {
        int next, guarded, cleanup;
        List<Port> open = new ArrayList<>(List.of(new Port(-1, "进入")));
        Deque<List<Port>> breaks = new ArrayDeque<>(), continues = new ArrayDeque<>();
        void connect(int to) {
            for (var port : open) emit("EDGE", port.source(), to, port.label());
            open = new ArrayList<>();
        }
        void pending(int at, String label) {
            open = new ArrayList<>(List.of(new Port(at, label)));
        }
        void add(String kind) {
            int id = next++;
            connect(id);
            pending(id, "继续");
            if (kind.equals("UNKNOWN")) emit("EDGE", id, -3, "未解析");
        }
        void transfer(Tree t) {
            boolean stop = t instanceof BreakTree || t instanceof ContinueTree;
            boolean named = t instanceof BreakTree b && b.getLabel()!=null
                || t instanceof ContinueTree c && c.getLabel()!=null;
            if (cleanup > 0 || named) {
                emit("EDGE", next-1, -3, named ? "带标签的跳转" : "需核对 finally 或资源释放");
            } else if (stop) {
                var jumps = t instanceof BreakTree ? breaks : continues;
                if (!jumps.isEmpty()) jumps.peek().add(new Port(next-1, t instanceof BreakTree ? "跳出" : "下一轮"));
                else emit("EDGE", next-1, -3, "跳转目标未解析");
            } else if (t instanceof ThrowTree) {
                emit("EDGE", next-1, guarded > 0 ? -3 : -2, guarded > 0 ? "异常分派待核实" : "抛出");
            } else {
                emit("EDGE", next-1, -2, "返回");
            }
            open = new ArrayList<>();
        }
    }

    private static final class Scan extends TreePathScanner<Void, String> {
        final CompilationUnitTree unit;
        final Trees trees;
        final Types types;
        final JavacTask task;
        final SourcePositions pos;
        final NavigableSet<Long> errors;
        final Set<String> imports;
        final String file;
        Flow flow;
        Deque<String> contexts = new ArrayDeque<>();
        int loopDepth, lambdaDepth;
        List<String> prefixes = List.of("");
        Scan(JavacTask task, CompilationUnitTree unit, NavigableSet<Long> errors) {
            this.task = task;
            this.unit = unit;
            this.errors = errors;
            file = file(unit.getSourceFile());
            trees = Trees.instance(task);
            types = task.getTypes();
            pos = trees.getSourcePositions();
            imports = unit.getImports().stream().map(i -> i.getQualifiedIdentifier().toString())
                .collect(Collectors.toSet());
        }

        long start(Tree t) { return pos.getStartPosition(unit, t); }
        long finish(Tree t) { return pos.getEndPosition(unit, t); }
        boolean located(Tree t) { return start(t) >= 0 && finish(t) > start(t); }
        long line(Tree t) { return unit.getLineMap().getLineNumber(start(t)); }
        long end(Tree t) { return unit.getLineMap().getLineNumber(finish(t)-1); }
        boolean hasError(Tree t) {
            // javac 的错误恢复会为有歧义的重载返回首个声明，不能将它作为已解析边。
            Long point = errors.ceiling(start(t));
            return point != null && point < finish(t);
        }
        String owner(ExecutableElement m) {
            return task.getElements().getBinaryName((TypeElement)m.getEnclosingElement()).toString();
        }
        String id(ExecutableElement m) {
            return owner(m) + "#" + m.getSimpleName() + "(" + m.getParameters().stream()
                .map(p -> types.erasure(p.asType()).toString()).collect(Collectors.joining(",")) + ")";
        }
        void event(String type, Tree t, String kind, String value, String target) {
            if (!located(t)) return;
            // 文本仅供显示，判定特征变化需保留完整参数和控制上下文的摘要。
            String context = String.join(" / ",contexts);
            String fingerprint = "";
            if (type.equals("CALL") || type.equals("FEATURE")) {
                String evidence = t instanceof ExpressionTree ? t.toString() : value;
                fingerprint = digest(context + "\u0000" + evidence);
            }
            emit(type, line(t), end(t), kind, value, target, contexts.size(), shortText(context), fingerprint);
            if (type.equals("STEP") || type.equals("CALL")) flow.add(kind);
        }
        void step(Tree t, String kind, Object label) {
            event("STEP", t, kind, shortText(label), "");
        }
        void feature(Tree t, String kind, String value) {
            event("FEATURE", t, kind, value, "");
        }
        void unknown(Tree t, String label) {
            if (located(t)) emit("GAP", line(t), shortText(label));
        }
        void nested(Tree t, String caller, String condition) {
            contexts.addLast(shortText(condition));
            try { scan(t, caller); } finally { contexts.removeLast(); }
        }

        String annotationName(AnnotationTree a) {
            String name = a.getAnnotationType().toString();
            return name.substring(name.lastIndexOf('.') + 1);
        }
        boolean imported(String annotation, String qualified) {
            if (annotation.contains(".")) return annotation.equals(qualified);
            int dot = qualified.lastIndexOf('.');
            return annotation.equals(qualified.substring(dot + 1)) &&
                (imports.contains(qualified) || imports.contains(qualified.substring(0, dot) + ".*"));
        }
        void generationSignals(ModifiersTree modifiers) {
            // 仅检查语法树中的注解和导入，不能从注释、字符串或同名业务注解推断生成方法。
            for (var a : modifiers.getAnnotations()) {
                if (!located(a)) continue;
                String annotation = a.getAnnotationType().toString();
                String name = annotationName(a);
                boolean lombok = annotation.startsWith("lombok.") ||
                    imports.stream().anyMatch(i -> i.startsWith("lombok.") && i.endsWith("." + annotation)) ||
                    (imports.contains("lombok.*") && switch (name) {
                        case "Data", "Value", "Builder", "Getter", "Setter", "EqualsAndHashCode",
                             "NoArgsConstructor", "RequiredArgsConstructor", "AllArgsConstructor",
                             "ToString", "With", "Synchronized", "SneakyThrows" -> true;
                        default -> false;
                    });
                if (lombok || name.equals("Generated") || imported(annotation, "org.mapstruct.Mapper"))
                    emit("GENERATED",file,line(a),shortText(annotation));
            }
        }

        @Override public Void visitVariable(VariableTree t, String caller) {
            generationSignals(t.getModifiers());
            return super.visitVariable(t,caller);
        }
        // 只取注解明示的文本，保留未求值的表达式供界面提示缺口。
        Map<String, List<String>> args(AnnotationTree a) {
            Map<String, List<String>> out = new LinkedHashMap<>();
            for (ExpressionTree expr : a.getArguments()) {
                String key = "value";
                if (expr instanceof AssignmentTree assign) {
                    key = assign.getVariable().toString();
                    expr = assign.getExpression();
                }
                List<? extends ExpressionTree> items =
                    expr instanceof NewArrayTree array && array.getInitializers() != null
                    ? array.getInitializers() : List.of(expr);
                for (var item : items) {
                    String value = item instanceof LiteralTree literal ? String.valueOf(literal.getValue())
                        : key.equals("method") ? item.toString().replaceFirst("^.*\\.", "") : "?";
                    out.computeIfAbsent(key, k -> new ArrayList<>()).add(value);
                }
            }
            return out;
        }
        List<String> routes(Map<String,List<String>> args) {
            return args.getOrDefault("path", args.getOrDefault("value", List.of("")));
        }

        @Override public Void visitClass(ClassTree t, String ignored) {
            generationSignals(t.getModifiers());
            var saved = prefixes;
            var outerScopes = contexts;
            int outerLoop = loopDepth, outerLambda = lambdaDepth;
            // 匿名类的方法是新的可执行体。创建点的循环层数、锁和条件不能附到方法体。
            prefixes = List.of("");
            contexts = new ArrayDeque<>();
            loopDepth = lambdaDepth = 0;
            if (trees.getElement(getCurrentPath()) instanceof TypeElement type) {
                for (var sup : types.directSupertypes(type.asType())) {
                    if (types.asElement(sup) instanceof TypeElement parent && trees.getPath(parent) != null)
                        emit("SUPERTYPE",task.getElements().getBinaryName(type),
                            task.getElements().getBinaryName(parent));
                }
            }
            for (var a : t.getModifiers().getAnnotations()) {
                if (annotationName(a).equals("RequestMapping")) {
                    prefixes = routes(args(a));
                }
            }
            try { return super.visitClass(t, null); }
            finally {
                prefixes = saved;
                contexts = outerScopes;
                loopDepth = outerLoop;
                lambdaDepth = outerLambda;
            }
        }

        private void annotation(AnnotationTree a) {
            String name = annotationName(a);
            var args = args(a);
            switch (name) {
                case "GetMapping", "PostMapping", "DeleteMapping", "PutMapping", "PatchMapping", "RequestMapping" -> {
                    if (hasError(a)) unknown(a, "仅识别路由声明，框架绑定未验证");
                    var verbs = name.equals("RequestMapping") ? args.getOrDefault("method",List.of("HTTP"))
                        : List.of(name.substring(0,name.length()-7).toUpperCase(Locale.ROOT));
                    var paths = routes(args);
                    if ((long)verbs.size() * paths.size() * prefixes.size() > 100) {
                        unknown(a,"路由数量过多"); return;
                    }
                    for (String verb : verbs) for (String prefix : prefixes) for (String path : paths) {
                        String full = ("/" + prefix + "/" + path).replaceAll("/+", "/");
                        if (full.contains("?") || full.contains("${")) unknown(a,"路径需解析配置");
                        emit("ENTRY", shortText(verb + " " + full), line(a));
                    }
                }
                case "Scheduled" -> {
                    if (hasError(a)) unknown(a, "仅识别定时声明，触发配置未验证");
                    String schedule = String.join(" ",args.getOrDefault("cron", args.getOrDefault("value",List.of())));
                    if (schedule.isEmpty()) schedule = args.toString();
                    if (schedule.contains("?") && !schedule.contains(" ") || schedule.contains("${"))
                        unknown(a,"定时配置未解析");
                    emit("ENTRY", shortText((args.containsKey("cron") || args.containsKey("value")
                        ? "CRON " : "Scheduled ") + schedule), line(a));
                }
                case "Sql", "Select", "Insert", "Update", "Delete" -> {
                    if (hasError(a)) unknown(a,"仅识别 SQL 声明，持久层绑定未验证");
                    event("SQL",a,name,String.join(" ",args.getOrDefault("value", List.of("?"))),"");
                }
                case "SelectProvider", "InsertProvider", "UpdateProvider", "DeleteProvider" ->
                    unknown(a,"动态 SQL 提供者");
            }
        }

        @Override public Void visitMethod(MethodTree t, String ignored) {
            if (!located(t)) return null;  // javac 自动添加的默认构造器无源码范围
            generationSignals(t.getModifiers());
            if (!(trees.getElement(getCurrentPath()) instanceof ExecutableElement method)
                    || !(method.getEnclosingElement() instanceof TypeElement type)) {
                emit("ERROR",file,line(t),"unbound.method");
                return null;
            }
            if (type.getKind() == ElementKind.ANNOTATION_TYPE) return null;
            String key = id(method);
            emit("METHOD",key,method.getSimpleName(),owner(method),file,line(t),end(t),
                digest(t.toString()),t.getBody()==null ? "abstract" : "concrete",
                t.getBody()==null ? "" : digest(t.getBody().toString()));
            var previousFlow = flow;
            flow = new Flow();
            for (var a : t.getModifiers().getAnnotations()) annotation(a);
            if (t.getBody()!=null && type.getNestingKind().isNested()) feature(t,"INNER",owner(method));
            if (method.getModifiers().contains(Modifier.SYNCHRONIZED)) {
                feature(t, "LOCK", method.getModifiers().contains(Modifier.STATIC) ? owner(method)+".class" : "this");
                step(t,"LOCK","synchronized");
                contexts.addLast("synchronized 方法");
            }
            if (t.getBody() != null) scan(t.getBody(), key);
            if (method.getModifiers().contains(Modifier.SYNCHRONIZED)) contexts.removeLast();
            flow.connect(t.getBody() == null ? -3 : -2);
            flow = previousFlow;
            emit("CLOSE");
            return null;
        }

        boolean subtype(ExecutableElement ref, String target) {
            TypeElement t = task.getElements().getTypeElement(target);
            return t != null && types.isSubtype(types.erasure(ref.getEnclosingElement().asType()),
                types.erasure(t.asType()));
        }
        // 仅对已经绑定的 JDK 方法标记特征。队列以声明类型判定，不能凭同名 put、send 等猜测。
        String api(ExecutableElement ref, String owner, String name) {
            if (owner.startsWith("java.util.")) {
                if (Set.of("offer","add","put","take","poll","remove","peek","drainTo",
                           "push","pop","offerFirst","offerLast","takeFirst","takeLast").contains(name)
                    && subtype(ref,"java.util.Queue")) return "QUEUE";
                if (owner.startsWith("java.util.concurrent.")) {
                    if (owner.startsWith("java.util.concurrent.locks.") &&
                        Set.of("lock","lockInterruptibly","tryLock","readLockInterruptibly","writeLockInterruptibly").contains(name))
                        return "LOCK";
                    if (Set.of("submit","execute","invokeAll","invokeAny","schedule","scheduleAtFixedRate",
                        "scheduleWithFixedDelay","fork","join").contains(name) || name.endsWith("Async")) return "CONCURRENT";
                }
                if (owner.startsWith("java.util.stream.") && name.equals("parallel")) return "PARALLEL";
                if ((owner.startsWith("java.util.stream.") || owner.equals("java.util.Optional"))
                    && (name.startsWith("map") || name.startsWith("flatMap"))) return "CONVERT";
            }
            if (owner.equals("java.lang.Thread") && name.equals("start")) return "CONCURRENT";
            if ((owner.startsWith("java.lang.") && (name.startsWith("parse") || name.equals("valueOf")))
                || (owner.startsWith("java.time.") && name.equals("parse"))) return "CONVERT";
            if (owner.startsWith("java.net.") && Set.of("send","sendAsync","connect","openStream",
                "openConnection","getResponseCode","getInputStream","getOutputStream").contains(name)) return "EXTERNAL";
            return "";
        }
        @Override public Void visitTypeCast(TypeCastTree t, String caller) {
            super.visitTypeCast(t,caller);
            if (caller!=null && located(t) && !hasError(t)) feature(t,"CONVERT",shortText(t.getType()));
            return null;
        }
        @Override public Void visitMethodInvocation(MethodInvocationTree t, String caller) {
            super.visitMethodInvocation(t,caller);
            if (caller == null || !located(t)) return null;
            String label = shortText(t);
            if (hasError(t) || !(trees.getElement(getCurrentPath()) instanceof ExecutableElement ref)
                || !(ref.getEnclosingElement() instanceof TypeElement)) {
                unknown(t, "无法绑定调用 " + shortText(t.getMethodSelect()));
                step(t,"UNKNOWN",label);
                return null;
            }
            String owner = owner(ref);
            String name = ref.getSimpleName().toString();
            if (trees.getPath(ref) != null) {
                event("CALL",t,lambdaDepth == 0 ? "CALL" : "LAMBDA",label,id(ref));
            } else if (name.equals("parallelStream") && owner.startsWith("java.util.")) {
                feature(t,"PARALLEL","parallelStream");
                step(t,"PARALLEL",label);
            } else if (owner.startsWith("java.sql.") && !t.getArguments().isEmpty()
                    && (name.startsWith("execute") || name.equals("prepareStatement"))) {
                ExpressionTree sql = t.getArguments().get(0);
                if (sql instanceof LiteralTree lit && lit.getValue() instanceof String text)
                    event("SQL",t,"JDBC",text,"");
                else unknown(t,"动态 JDBC 调用");
                step(t,"JDBC",name);
            } else if (owner.startsWith("java.lang.reflect.")) {
                unknown(t,"反射调用");
                step(t,"UNKNOWN",label);
            } else {
                String kind = api(ref,owner,name);
                if (!kind.isEmpty()) {
                    feature(t, kind, owner + "." + name);
                    step(t,kind,label);
                }
            }
            return null;
        }

        @Override public Void visitNewClass(NewClassTree t, String caller) {
            super.visitNewClass(t,caller);
            if (caller != null && hasError(t)) {
                unknown(t,"无法绑定构造器 " + shortText(t.getIdentifier()));
                step(t,"UNKNOWN",shortText(t));
            } else if (caller != null && trees.getElement(getCurrentPath()) instanceof ExecutableElement ref) {
                TreePath target = trees.getPath(ref);
                if (target != null && pos.getEndPosition(target.getCompilationUnit(), target.getLeaf()) >= 0)
                    event("CALL",t,"CALL",shortText(t),id(ref));
            }
            return null;
        }

        void branch(Tree t, Tree condition, Tree yes, Tree no, String caller) {
            scan(condition,caller);
            String test = shortText(condition);
            feature(t,"COND",test);
            step(t,"COND",test);
            int fork = flow.next - 1;
            flow.pending(fork,"是");
            nested(yes,caller,"是 " + test);
            var exits = flow.open;
            flow.pending(fork,"否");
            if (no!=null) nested(no,caller,"否 " + test);
            flow.open.addAll(exits);
        }
        @Override public Void visitIf(IfTree t, String caller) {
            if (caller == null) return super.visitIf(t,caller);
            branch(t,t.getCondition(),t.getThenStatement(),t.getElseStatement(),caller);
            return null;
        }

        @Override public Void visitConditionalExpression(ConditionalExpressionTree t, String caller) {
            if (caller == null) return super.visitConditionalExpression(t,caller);
            branch(t,t.getCondition(),t.getTrueExpression(),t.getFalseExpression(),caller);
            return null;
        }

        @Override public Void visitBinary(BinaryTree t, String caller) {
            if (caller == null) return super.visitBinary(t,caller);
            if (t.getKind() == Tree.Kind.CONDITIONAL_AND)
                branch(t,t.getLeftOperand(),t.getRightOperand(),null,caller);
            else if (t.getKind() == Tree.Kind.CONDITIONAL_OR)
                branch(t,t.getLeftOperand(),null,t.getRightOperand(),caller);
            else return super.visitBinary(t,caller);
            return null;
        }

        @Override public Void visitLambdaExpression(LambdaExpressionTree t, String caller) {
            if (caller == null) return super.visitLambdaExpression(t,caller);
            int outer = loopDepth;
            loopDepth = 0;
            lambdaDepth++;
            // Lambda 是独立执行体，不能将其返回值连到外层方法的下一步。
            step(t,"BOUNDARY","Lambda · 调用时机待核实");
            Flow parent = flow;
            flow = new Flow();
            flow.next = parent.next;
            flow.pending(parent.next - 1,"可能回调");
            try { nested(t.getBody(),caller,"Lambda"); }
            finally {
                flow.connect(-2);
                parent.next = flow.next;
                flow = parent;
                lambdaDepth--;
                loopDepth = outer;
            }
            return null;
        }

        private void loop(Tree t, Tree condition, Tree body, String test, String caller, boolean post) {
            String scope = "循环 " + shortText(test);
            feature(t,"LOOP",String.valueOf(++loopDepth));
            flow.breaks.push(new ArrayList<>());
            flow.continues.push(new ArrayList<>());
            int first = flow.next;
            if (!post) {
                scan(condition,caller);
                step(t,"LOOP",scope);
                flow.pending(flow.next-1,"进入循环");
            } else {
                step(t,"BOUNDARY","do · 首次执行");
            }
            int check = flow.next-1;
            nested(body,caller,scope);
            flow.open.addAll(flow.continues.pop());
            if (post) {
                scan(condition,caller);
                step(t,"LOOP",scope);
                check = flow.next-1;
            } else if (t instanceof ForLoopTree f) {
                for (var u : f.getUpdate()) nested(u,caller,"更新 " + scope);
            }
            for (var p : flow.open) emit("EDGE",p.source(),first,
                p.label().equals("继续") ? "回到循环" : p.label() + " · 回到循环");
            flow.open = flow.breaks.pop();
            if (condition != null || t instanceof EnhancedForLoopTree) flow.open.add(new Port(check,"循环结束"));
            loopDepth--;
        }
        @Override public Void visitForLoop(ForLoopTree t, String caller) {
            if (caller == null) return super.visitForLoop(t,caller);
            scan(t.getInitializer(),caller);
            loop(t,t.getCondition(),t.getStatement(),t.getCondition()==null ? "true" : t.getCondition().toString(),caller,false);
            return null;
        }
        @Override public Void visitEnhancedForLoop(EnhancedForLoopTree t, String caller) {
            if (caller == null) return super.visitEnhancedForLoop(t,caller);
            scan(t.getExpression(),caller);
            loop(t,null,t.getStatement(),t.getVariable() + " : " + t.getExpression(),caller,false);
            return null;
        }
        @Override public Void visitWhileLoop(WhileLoopTree t, String caller) {
            if (caller == null) return super.visitWhileLoop(t,caller);
            loop(t,t.getCondition(),t.getStatement(),t.getCondition().toString(),caller,false);
            return null;
        }
        @Override public Void visitDoWhileLoop(DoWhileLoopTree t, String caller) {
            if (caller == null) return super.visitDoWhileLoop(t,caller);
            loop(t,t.getCondition(),t.getStatement(),t.getCondition().toString(),caller,true);
            return null;
        }

        @Override public Void visitTry(TryTree t, String caller) {
            if (caller == null) return super.visitTry(t,caller);
            step(t,"TRY","try · 异常匹配待核实");
            int start = flow.next - 1;
            emit("EDGE",start,-3,"未捕获异常或资源释放待核实");
            boolean cleanup = t.getFinallyBlock()!=null || !t.getResources().isEmpty();
            if (cleanup) flow.cleanup++;
            flow.guarded++;
            scan(t.getResources(),caller);
            nested(t.getBlock(),caller,"try");
            flow.guarded--;
            var exits = flow.open;
            for (var clause : t.getCatches()) {
                flow.pending(start,"可能捕获");
                scan(clause,caller);
                exits.addAll(flow.open);
            }
            flow.open = exits;
            if (cleanup) flow.cleanup--;
            if (t.getFinallyBlock()!=null) {
                step(t.getFinallyBlock(),"BOUNDARY","finally · 正常出口");
                nested(t.getFinallyBlock(),caller,"finally");
            }
            return null;
        }

        @Override public Void visitSwitch(SwitchTree t, String caller) {
            if (caller == null) return super.visitSwitch(t,caller);
            scan(t.getExpression(),caller);
            feature(t,"COND",shortText(t.getExpression()));
            step(t,"SWITCH",t.getExpression());
            int at = flow.next - 1;
            flow.breaks.push(new ArrayList<>());
            flow.open.clear();
            boolean hasDefault = false;
            for (var c : t.getCases()) {
                if (c.getExpressions().isEmpty()) hasDefault = true;
                flow.open.add(new Port(at,"匹配"));
                scan(c,caller);
                if (c.getCaseKind()==CaseTree.CaseKind.RULE) {
                    flow.breaks.peek().addAll(flow.open);
                    flow.open = new ArrayList<>();
                }
            }
            if (!hasDefault) flow.open.add(new Port(at,"其他"));
            flow.open.addAll(flow.breaks.pop());
            return null;
        }
        @Override public Void visitSwitchExpression(SwitchExpressionTree t, String caller) {
            if (caller == null) return super.visitSwitchExpression(t,caller);
            scan(t.getExpression(),caller);
            feature(t,"COND",shortText(t.getExpression()));
            step(t,"SWITCH",t.getExpression());
            int at = flow.next - 1;
            emit("EDGE",at,-3,"yield 跳转待核实");
            List<Port> exits = new ArrayList<>();
            for (var c : t.getCases()) {
                flow.pending(at,"可能匹配");
                scan(c,caller);
                exits.addAll(flow.open);
            }
            flow.open = exits;
            return null;
        }

        @Override public Void scan(Tree t, String caller) {
            if (caller == null || t == null || !located(t)) return super.scan(t,caller);
            String scope = null;
            if (t instanceof SynchronizedTree lock) {
                scope = "synchronized " + shortText(lock.getExpression());
                step(t,"LOCK",scope);
                feature(t,"LOCK",shortText(lock.getExpression()));
            }
            else if (t instanceof CatchTree c) { scope = "catch " + c.getParameter(); step(t,"CATCH",scope); }
            else if (t instanceof CaseTree c) { scope = c.getExpressions().isEmpty() ? "default" : "case " + c.getExpressions(); step(t,"CASE",scope); }
            else if (t instanceof MemberReferenceTree) { unknown(t,"方法引用 " + shortText(t)); step(t,"UNKNOWN",t); }
            else if (t instanceof ErroneousTree) { unknown(t,"语法错误"); step(t,"UNKNOWN","语法错误"); }
            if (scope != null) contexts.addLast(shortText(scope));
            try {
                Void result = super.scan(t,caller);
                if (t instanceof ReturnTree || t instanceof ThrowTree || t instanceof BreakTree || t instanceof ContinueTree) {
                    step(t,t.getKind().name(),t);
                    flow.transfer(t);
                }
                return result;
            } finally {
                if (scope != null) contexts.removeLast();
            }
        }
    }
}
