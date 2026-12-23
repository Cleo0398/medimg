package com.medimg.architecture;

import static org.assertj.core.api.Assertions.assertThat;

import java.lang.annotation.Annotation;
import java.lang.reflect.AnnotatedParameterizedType;
import java.lang.reflect.AnnotatedArrayType;
import java.lang.reflect.AnnotatedType;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.lang.reflect.Parameter;
import java.lang.reflect.ParameterizedType;
import java.lang.reflect.Type;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.config.BeanDefinition;
import org.springframework.context.annotation.ClassPathScanningCandidateComponentProvider;
import org.springframework.core.type.filter.AnnotationTypeFilter;
import org.springframework.validation.annotation.Validated;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

import com.medimg.shared.web.ListSizeFirst;
import com.medimg.shared.web.ListSizeFirst.ListSize;

import jakarta.validation.Constraint;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Size;

/**
 * A collection in a request body whose elements are checked must have its {@code @Size} in {@link ListSize}, and the
 * endpoint that takes the body must be validated with {@link ListSizeFirst}, so sizes are checked before elements.
 */
class RequestListSizeTest {

    /** The lists that must be found; a list added later is found by the scan and checked as well. */
    private static final Set<String> KNOWN_LISTS = Set.of(
            "ImagingController.InitRequest.files",
            "ImagingController.InitRequest.sliceSpacingMm",
            "ImagingController.CompleteRequest.files",
            "ImagingController.CompletedFileRequest.parts",
            "ReportController.UpdateRequest.keyImages");

    /** A request that has its own working sequence for its list. */
    private static final String OWN_SEQUENCE = "com.medimg.identity.api.AuthController$RefreshRequest";

    private record CheckedList(String name, Field field, Method endpoint) {
    }

    private record Scan(List<CheckedList> lists, List<String> unsupported) {
    }

    @Test
    void everyCheckedListHasItsSizeCheckedFirst() throws Exception {
        Scan scan = scan();

        Set<String> names = new TreeSet<>();
        scan.lists().forEach(l -> names.add(l.name()));
        assertThat(names).containsAll(KNOWN_LISTS);

        List<String> problems = new ArrayList<>(scan.unsupported());
        for (CheckedList list : scan.lists()) {
            Size size = list.field().getAnnotation(Size.class);
            if (size == null || size.max() == Integer.MAX_VALUE || !Arrays.asList(size.groups()).contains(ListSize.class)) {
                problems.add(list.name() + " needs a @Size with a max in ListSize");
            }
            if (!namesListSizeFirst(list.endpoint())) {
                problems.add(list.endpoint().getDeclaringClass().getSimpleName() + "." + list.endpoint().getName()
                        + " must validate its body with @Validated(ListSizeFirst.class)");
            }
        }
        assertThat(problems).isEmpty();
    }

    private static boolean namesListSizeFirst(Method endpoint) {
        for (Parameter parameter : endpoint.getParameters()) {
            if (parameter.isAnnotationPresent(RequestBody.class)) {
                Validated validated = parameter.getAnnotation(Validated.class);
                return validated != null && Arrays.asList(validated.value()).contains(ListSizeFirst.class);
            }
        }
        return false;
    }

    private static Scan scan() throws Exception {
        var scanner = new ClassPathScanningCandidateComponentProvider(false);
        scanner.addIncludeFilter(new AnnotationTypeFilter(RestController.class));
        Scan scan = new Scan(new ArrayList<>(), new ArrayList<>());
        for (BeanDefinition bean : scanner.findCandidateComponents("com.medimg")) {
            Class<?> controller = Class.forName(bean.getBeanClassName());
            for (Method method : controller.getDeclaredMethods()) {
                for (Parameter parameter : method.getParameters()) {
                    if (parameter.isAnnotationPresent(RequestBody.class)) {
                        String where = controller.getSimpleName() + "." + method.getName();
                        Class<?> type = parameter.getType();
                        if (isContainer(type)) {
                            scan.unsupported().add(where + ": a body that is a collection, map or array is not supported by this rule");
                        } else {
                            collect(type, method, new HashSet<>(), scan);
                        }
                    }
                }
            }
        }
        return scan;
    }

    private static void collect(Class<?> type, Method endpoint, Set<Class<?>> seen, Scan scan) {
        if (!type.getName().startsWith("com.medimg") || type.isEnum() || type.getName().equals(OWN_SEQUENCE)
                || !seen.add(type)) {
            return;
        }
        for (Class<?> c = type; c != null && c.getName().startsWith("com.medimg"); c = c.getSuperclass()) {
            for (Field field : c.getDeclaredFields()) {
                if (!Modifier.isStatic(field.getModifiers())) {
                    collect(field, c, endpoint, seen, scan);
                }
            }
        }
    }

    private static void collect(Field field, Class<?> owner, Method endpoint, Set<Class<?>> seen, Scan scan) {
        String name = owner.getName().substring(owner.getName().lastIndexOf('.') + 1).replace('$', '.') + "." + field.getName();
        Class<?> fieldType = field.getType();
        boolean valid = field.isAnnotationPresent(Valid.class);
        AnnotatedType annotated = field.getAnnotatedType();
        if (fieldType.isArray()) {
            if (valid || deepChecked(((AnnotatedArrayType) annotated).getAnnotatedGenericComponentType())) {
                scan.unsupported().add(name + ": an array with checked elements is not supported by this rule");
            }
        } else if (Map.class.isAssignableFrom(fieldType)) {
            AnnotatedType[] arguments = typeArguments(annotated);
            if (valid || (arguments.length == 2 && deepChecked(arguments[1]))) {
                scan.unsupported().add(name + ": a map with checked values is not supported by this rule");
            }
        } else if (Collection.class.isAssignableFrom(fieldType)) {
            AnnotatedType[] arguments = typeArguments(annotated);
            AnnotatedType element = arguments.length == 1 ? arguments[0] : null;
            boolean checked = valid || (element != null && deepChecked(element));
            if (element != null && isContainer(rawType(element.getType()))) {
                if (checked) {
                    scan.unsupported().add(name + ": a collection of collections, maps or arrays is not supported by this rule");
                }
            } else {
                if (checked && !(element != null && rawType(element.getType()).isEnum())) {
                    scan.lists().add(new CheckedList(name, field, endpoint));
                }
                if (element != null) {
                    collect(rawType(element.getType()), endpoint, seen, scan);
                }
            }
        } else {
            collect(fieldType, endpoint, seen, scan);
        }
    }

    private static AnnotatedType[] typeArguments(AnnotatedType type) {
        return type instanceof AnnotatedParameterizedType p ? p.getAnnotatedActualTypeArguments() : new AnnotatedType[0];
    }

    private static boolean isContainer(Class<?> type) {
        return type.isArray() || Collection.class.isAssignableFrom(type) || Map.class.isAssignableFrom(type);
    }

    private static boolean deepChecked(AnnotatedType type) {
        if (hasCheck(type)) {
            return true;
        }
        if (type instanceof AnnotatedArrayType array) {
            return deepChecked(array.getAnnotatedGenericComponentType());
        }
        for (AnnotatedType argument : typeArguments(type)) {
            if (deepChecked(argument)) {
                return true;
            }
        }
        return false;
    }

    private static boolean hasCheck(AnnotatedType element) {
        for (Annotation annotation : element.getAnnotations()) {
            if (annotation instanceof Valid || annotation.annotationType().isAnnotationPresent(Constraint.class)) {
                return true;
            }
        }
        return false;
    }

    private static Class<?> rawType(Type type) {
        if (type instanceof Class<?> c) {
            return c;
        }
        if (type instanceof ParameterizedType p) {
            return (Class<?>) p.getRawType();
        }
        return Object.class;
    }
}
