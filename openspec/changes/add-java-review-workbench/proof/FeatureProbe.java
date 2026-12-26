import java.nio.file.*;
import java.util.*;
import javax.tools.*;
import javax.lang.model.element.*;
import com.sun.source.util.*;
import com.sun.source.tree.*;

/** 只分析随附的 demo 包。标准输出为小型 TSV 中间表，不执行目标代码。 */
class FeatureProbe {
    static String key(ExecutableElement e) {
        return e.getEnclosingElement()+"#"+e;
    }
    public static void main(String[] args) throws Exception {
        var root = Path.of(args[0]).toAbsolutePath().normalize();
        var compiler = ToolProvider.getSystemJavaCompiler();
        try (var fm = compiler.getStandardFileManager(null, Locale.ROOT, java.nio.charset.StandardCharsets.UTF_8);
             var stream = Files.list(root.resolve("demo"))) {
            var sources = stream.filter(f->f.toString().endsWith(".java")).sorted().toList();
            var errors = new DiagnosticCollector<JavaFileObject>();
            JavacTask task = (JavacTask)compiler.getTask(null, fm, errors,
                    List.of("-source","17","-proc:none","-implicit:none","-classpath",root.toString()),
                    null, fm.getJavaFileObjectsFromPaths(sources));
            var units = task.parse();
            task.analyze();
            for (var d:errors.getDiagnostics()) {
                if (d.getKind()==Diagnostic.Kind.ERROR) throw new IllegalStateException(d.toString());
            }
            var trees=Trees.instance(task);
            var pos=trees.getSourcePositions();
            for (var unit:units) {
                String path=root.relativize(Path.of(unit.getSourceFile().toUri())).toString().replace('\\','/');
                new TreePathScanner<Void,String>() {
                    void emit(String kind,String key,String value,Tree t) {
                        long start=pos.getStartPosition(unit,t), end=pos.getEndPosition(unit,t);
                        if(start<0 || end<0) return;
                        System.out.println(String.join("\t",kind,key,value,path,
                            ""+unit.getLineMap().getLineNumber(start),
                            ""+unit.getLineMap().getLineNumber(end-1)));
                    }
                    @Override public Void visitMethod(MethodTree t,String parent) {
                        if (t.getBody()==null || t.getReturnType()==null) return null;
                        if (!(trees.getElement(getCurrentPath()) instanceof ExecutableElement m)) return null;
                        String id=key(m);
                        emit("METHOD",id,m.getSimpleName().toString(),t);
                        for (var a:t.getModifiers().getAnnotations()) {
                            if(a.getArguments().size()!=1)continue;
                            ExpressionTree expr=a.getArguments().get(0);
                            if(expr instanceof AssignmentTree assign) expr=assign.getExpression();
                            if(expr instanceof LiteralTree lit)
                                emit(a.getAnnotationType().toString(),id,String.valueOf(lit.getValue()),a);
                        }
                        return super.visitMethod(t,id);
                    }
                    int loopDepth;
                    @Override public Void scan(Tree t, String caller){
                        if (t==null || caller==null) return super.scan(t,caller);
                        boolean loop = t instanceof ForLoopTree || t instanceof EnhancedForLoopTree ||
                                       t instanceof WhileLoopTree || t instanceof DoWhileLoopTree;
                        if (loop) emit("LOOP",caller,Integer.toString(++loopDepth),t);
                        if (t instanceof SynchronizedTree lock) emit("LOCK",caller,"synchronized",lock);
                        if (t instanceof IfTree cond) emit("COND",caller,cond.getCondition().toString(),cond);
                        if (t instanceof ConditionalExpressionTree cond) emit("COND",caller,cond.getCondition().toString(),cond);
                        if (t instanceof ReturnTree ret) emit("RETURN",caller,String.valueOf(ret.getExpression()),ret);
                        try { return super.scan(t,caller); }
                        finally { if(loop)loopDepth--; }
                    }
                    @Override public Void visitMethodInvocation(MethodInvocationTree t,String caller) {
                        if(caller!=null && trees.getElement(getCurrentPath()) instanceof ExecutableElement x &&
                            x.getSimpleName().contentEquals("parallelStream") &&
                            x.getEnclosingElement().toString().startsWith("java.util."))
                            emit("PARALLEL",caller,"parallelStream",t);
                        if(caller!=null && trees.getElement(getCurrentPath()) instanceof ExecutableElement m &&
                           m.getEnclosingElement().toString().startsWith("demo.") &&
                           m.getModifiers().contains(Modifier.STATIC))
                            emit("CALL",caller,key(m),t);
                        return super.visitMethodInvocation(t,caller);
                    }
                }.scan(unit,null);
            }
        }
    }
}
