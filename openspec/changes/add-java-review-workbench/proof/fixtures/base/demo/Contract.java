package demo;

import java.lang.annotation.*;

// 仅供静态分析样例。以下三个注解都是本地定义。
@Target(ElementType.METHOD)
@interface GetMapping { String value(); }
@Target(ElementType.METHOD)
@interface Scheduled { String value(); }
@Target(ElementType.METHOD)
@interface Sql { String value(); }
record Flight(String id) {}
